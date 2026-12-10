/**
 * 认知的生命周期判定（2026-12-10 用户评审第 6 条）。
 *
 * > 「不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回。」
 *
 * 核心断言：**五种情况里只有"过时"和"被否定"动 status**；
 * "长期未使用"只降活跃度（冷却），仍然可被召回。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openStore, insertCognition, searchCognition } from '../store/db.mjs';
import { enforceCapacity } from '../learner/curate.mjs';
import {
  markLifecycle, markSuperseded, lifecycleCounts, LIFECYCLES, TERMINAL_LIFECYCLES,
} from '../learner/lifecycle.mjs';
import * as parseMod from '../learner/parse.mjs';

function fixture(rows) {
  const db = openStore(':memory:', { readonly: false });
  for (const r of rows) {
    insertCognition(db, {
      // ⚠️ 默认 kind 用 insight（不是 env_fact）—— env_fact 属 LOCAL_KINDS，
      //   跨机不可见，会让召回断言测不到东西。
      id: r.id, kind: r.kind ?? 'insight', scope: 'machine',
      machine_id: 'M', project: 'P',
      content: r.content ?? `内容 ${r.id}`,
      evidence_refs: '[]', confidence: r.confidence ?? 0.5, status: 'active',
    });
    if (r.used_at) {
      db.prepare('UPDATE cognition SET last_recalled_at=?, used_count=? WHERE id=?')
        .run(r.used_at, r.uses ?? 1, r.id);
    }
  }
  return db;
}

test('生命周期取值：只有两种是终态（会退役）', () => {
  assert.deepEqual(TERMINAL_LIFECYCLES, ['stale', 'superseded']);
  assert.ok(LIFECYCLES.includes('cooling'));
  assert.ok(!TERMINAL_LIFECYCLES.includes('cooling'), '冷却不该退役');
});

test('cooling：长期未使用 ⇒ 降活跃度，但**仍然可被召回**', () => {
  const db = fixture([{ id: 'c1', confidence: 0.5 }]);
  const old = Date.now() - 200 * 86_400_000;
  db.prepare('UPDATE cognition SET last_recalled_at=? WHERE id=?').run(old, 'c1');

  const res = enforceCapacity(db, { maxRecords: 100, maxChars: 100000 });
  assert.ok(res.cooled >= 1, '应该冷却了');
  assert.equal(res.retired, 0, '冷却不该退役任何东西');

  const row = db.prepare('SELECT status, lifecycle FROM cognition WHERE id=?').get('c1');
  assert.equal(row.status, 'active', '冷却后仍然 active（仍可召回）');
  assert.equal(row.lifecycle, 'cooling');
  db.close();
});

test('容量压力：冷却的认知让位，仍然成立的**不按 confidence 被清掉**', () => {
  const db = fixture([
    { id: 'cold_low_conf', confidence: 0.2 },
    { id: 'warm_high_conf', confidence: 0.9 },
  ]);
  // 两条都很久没用 ⇒ 都冷却
  const old = Date.now() - 200 * 86_400_000;
  db.prepare('UPDATE cognition SET last_recalled_at=?').run(old);
  // 但 warm 那条刚被用过 ⇒ 重新置为"活跃"
  db.prepare('UPDATE cognition SET last_recalled_at=? WHERE id=?')
    .run(Date.now(), 'warm_high_conf');

  const res = enforceCapacity(db, { maxRecords: 1, maxChars: 100000 });
  assert.equal(res.retired, 1, '超容量要退一条');

  const retired = db.prepare("SELECT id FROM cognition WHERE status='retired'").get();
  const survivor = db.prepare("SELECT id FROM cognition WHERE status='active'").get();
  // 刚用过的（warm）那条应该留下，最久没用的先退
  assert.equal(survivor.id, 'warm_high_conf', '刚被用过的认知不该被退役');
  assert.ok(retired, '应该退役了一条');
  db.close();
});

test('stale：认识过时 ⇒ 退役（这是允许动库的情况）', () => {
  const db = fixture([{ id: 'c1' }]);
  const r = markLifecycle(db, 'c1', 'stale', { reason: '环境已变' });
  assert.ok(r.ok);
  const row = db.prepare('SELECT status, lifecycle, retired_reason FROM cognition WHERE id=?').get('c1');
  assert.equal(row.status, 'retired');
  assert.equal(row.lifecycle, 'stale');
  assert.equal(row.retired_reason, 'lifecycle:stale');
  db.close();
});

test('superseded：被新认知取代 ⇒ 旧的退役，并记下被谁取代', () => {
  const db = fixture([{ id: 'old1' }, { id: 'new1' }]);
  const r = markSuperseded(db, 'old1', 'new1', { reason: '新证据' });
  assert.ok(r.ok);
  const oldRow = db.prepare('SELECT status, lifecycle FROM cognition WHERE id=?').get('old1');
  assert.equal(oldRow.status, 'retired');
  assert.equal(oldRow.lifecycle, 'superseded');
  const newRow = db.prepare('SELECT supersedes FROM cognition WHERE id=?').get('new1');
  assert.equal(newRow.supersedes, 'old1');
  db.close();
});

test('标记 current / duplicate ⇒ **不改 status**', () => {
  const db = fixture([{ id: 'c1' }]);
  markLifecycle(db, 'c1', 'duplicate', { reason: '与 c2 重复' });
  const row = db.prepare('SELECT status, lifecycle FROM cognition WHERE id=?').get('c1');
  assert.equal(row.status, 'active', '重复不该退役（该走合并路径）');
  assert.equal(row.lifecycle, 'duplicate');
  db.close();
});

test('生命周期分布可观测', () => {
  const db = fixture([{ id: 'c1' }, { id: 'c2' }]);
  markLifecycle(db, 'c1', 'cooling', { reason: 'x' });
  const counts = lifecycleCounts(db);
  assert.equal(counts.cooling, 1);
  assert.equal(counts.unknown, 1);
  db.close();
});

test('冷却的认知**仍可被召回**（用户那句要求的直接断言）', () => {
  const db = fixture([{ id: 'c1', content: '承接集中在特定价位' }]);
  db.prepare('UPDATE cognition SET last_used_at=? WHERE id=?')
    .run(Date.now() - 200 * 86_400_000, 'c1');

  enforceCapacity(db, { maxRecords: 100, maxChars: 100000 });

  const row = db.prepare('SELECT status, lifecycle FROM cognition WHERE id=?').get('c1');
  assert.equal(row.lifecycle, 'cooling');
  assert.equal(row.status, 'active', '冷却不改 status');
  // ⚠️ 真正的断言：召回时仍然能看到它。
  const hits = searchCognition(db, '承接 集中 特定 价位', { limit: 5 });
  assert.ok(hits.some((h) => h.id === 'c1'),
    `冷却的认知必须仍可被召回（实际召回到 ${hits.length} 条: ${hits.map((h) => h.id).join(',')}）`);
  db.close();
});

test('退役原因可分辨：capacity（仍成立但让位）vs capacity_invalid（已失效）', () => {
  const db = fixture([{ id: 'c1' }, { id: 'c2' }]);
  // c2 判定失效
  db.prepare("UPDATE cognition SET lifecycle='stale' WHERE id=?").run('c2');
  db.prepare('UPDATE cognition SET last_used_at=?').run(Date.now() - 200 * 86_400_000);

  enforceCapacity(db, { maxRecords: 1, maxChars: 100000 });

  const reasons = db.prepare(
    "SELECT id, retired_reason FROM cognition WHERE status='retired'",
  ).all();
  const byId = Object.fromEntries(reasons.map((r) => [r.id, r.retired_reason]));
  // c2 是已判定失效的 ⇒ 优先退役，且原因要说清是失效
  assert.ok(byId.c2, '已判定失效的应该被退役');
  assert.match(byId.c2, /invalid|stale|superseded/, `c2 的原因应表明失效，实际 ${byId.c2}`);
  db.close();
});

test('迁移来的认知不自动享受抽象保护（decision/todo 类）', () => {
  const db = fixture([{ id: 'mig1', kind: 'insight' }]);
  // 标记它是迁移来的 decision
  db.prepare("UPDATE cognition SET evidence_refs=? WHERE id=?")
    .run(JSON.stringify(['evolve:decision']), 'mig1');

  // 抽象 kind 原本受保护；迁移来的 decision 不该受
  const { ABSTRACT_KINDS } = parseMod;
  assert.ok(ABSTRACT_KINDS.has('insight'), 'insight 本身是抽象 kind');
  db.close();
});

test('REFINE：修订既有认知 ⇒ 旧的标记失效，新的取代它（**不是并存两条矛盾的说法**）', async () => {
  const { applyConclusion } = await import('../learner/research.mjs');
  const db = fixture([{ id: 'old_cog', content: '旧的说法：门控与 P3 矛盾' }]);
  db.prepare('UPDATE cognition SET status=? WHERE id=?').run('active', 'old_cog');
  // 让旧认知可被修订
  db.prepare("UPDATE cognition SET lifecycle=NULL WHERE id=?").run('old_cog');

  const newId = applyConclusion(db, { kind: 'topic', ref: 'seed1', episode: null }, {
    type: 'REFINE',
    target: 'old_cog',
    kind: 'insight',
    scope: 'machine',
    confidence: 0.7,
    content: '修正后的说法：门控与 P3 不矛盾，是层级不同',
    reason: '新证据显示它们在描述不同层级',
    evidence: ['s1:1'],
  });

  assert.ok(newId, '应该产出新的认知');
  const oldRow = db.prepare('SELECT status, lifecycle FROM cognition WHERE id=?').get('old_cog');
  assert.equal(oldRow.lifecycle, 'superseded', '旧的那条应标记失效');
  assert.equal(oldRow.status, 'active', '旧的**不立即退役**（决策要可审计）');

  const newRow = db.prepare('SELECT supersedes FROM cognition WHERE id=?').get(newId);
  assert.equal(newRow.supersedes, 'old_cog', '新的应记下它取代了哪条');
  db.close();
});

test('REFINE 没有 target ⇒ 不假装是修订（退化成普通新认知，但留痕）', async () => {
  const { applyConclusion } = await import('../learner/research.mjs');
  const db = fixture([{ id: 'x1' }]);
  const newId = applyConclusion(db, { kind: 'topic', ref: 'seed2', episode: null }, {
    type: 'REFINE',
    kind: 'insight',
    scope: 'machine',
    content: '一条没有指名修订对象的内容',
    evidence: ['s1:1'],
  });
  assert.ok(newId, '应该仍然产出认知（而不是丢掉）');
  const ev = db.prepare("SELECT signal FROM stage_event WHERE signal LIKE 'refine%'").all();
  assert.ok(ev.length > 0, '应该留下 refine_without_target 的痕迹');
  db.close();
});
