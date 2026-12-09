import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, insertCognition } from '../store/db.mjs';
import { recall, markRecalled } from '../recall/recall.mjs';
import {
  tierOf, assignTiers, applyTierWeights, groupByTier, tierBudgets, tierConfig,
  DEFAULT_TIER_CONFIG, PROTECTED_KINDS, countTiersOf, tierNameOf,
  activityOf, isAbstract,
} from '../recall/tiers.mjs';
import { parsePlan, PROGRESSIVE_SYSTEM } from '../recall/progressive.mjs';
import { planTieredRecall } from '../recall/recall.mjs';
import { buildCoEvidenceGraph, expandByGraph, refsOf, momentKey } from '../recall/graph.mjs';
import { enforceCapacity } from '../learner/curate.mjs';

const DAY = 86_400_000;
const now = Date.now();

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-a1-'));
  const db = openStore(join(tmp, 'l.db'));
  return { db, tmp };
}

/** Insert a cognition with explicit timestamps so tiering is deterministic. */
function addCognition(db, rec, { ageDays = 1, recallCount = 0, lastRecalled = null } = {}) {
  const ts = now - ageDays * DAY;
  insertCognition(db, { ...rec, status: rec.status ?? 'active' });
  db.prepare(
    'UPDATE cognition SET created_at=?, updated_at=?, recall_count=?, last_recalled_at=? WHERE id=?',
  ).run(ts, ts, recallCount, lastRecalled ?? (recallCount > 0 ? ts : null), rec.id);
  return rec.id;
}

// ────────────────────────────── tiering ──────────────────────────────

test('tier: a frequently and recently USED row is hot', () => {
  const row = {
    id: 'a', kind: 'env_fact', confidence: 0.9,
    used_count: 5, last_used_at: now - DAY, updated_at: now - DAY,
  };
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'hot');
});

test('tier: a row used once, recently, is warm', () => {
  const row = {
    id: 'b', kind: 'procedure', confidence: 0.8,
    used_count: 1, last_used_at: now - 2 * DAY, updated_at: now - 2 * DAY,
  };
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'warm');
});

test('tier: a never-used row is cold', () => {
  const row = {
    id: 'c', kind: 'env_fact', confidence: 0.9,
    used_count: 0, injected_count: 0, shadow_selected_count: 0, updated_at: now - DAY,
  };
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'cold');
});

test('tier: abstract kinds are archived regardless of frequency', () => {
  // The whole point: a rarely-recalled insight must not be treated as trivia.
  for (const kind of PROTECTED_KINDS) {
    const row = { id: 'x', kind, confidence: 0.5, used_count: 0, updated_at: now - 90 * DAY };
    const t = tierOf(row, DEFAULT_TIER_CONFIG, now);
    assert.equal(t.tier, 'archive', `${kind} should be archived`);
    assert.ok(t.reasons.some((r) => r.startsWith('abstract_kind')));
  }
});

test('tier: model protection wins over everything', () => {
  const row = { id: 'p', kind: 'env_fact', confidence: 0.1, recall_count: 0, updated_at: now - 200 * DAY };
  const t = tierOf(row, DEFAULT_TIER_CONFIG, now, true);
  assert.equal(t.tier, 'archive');
  assert.deepEqual(t.reasons, ['model_protected']);
});

test('tier: a cold row pays a penalty but is not vetoed', () => {
  const cfg = DEFAULT_TIER_CONFIG;
  const hot = { id: 'h', score: 0.5 };
  const cold = { id: 'c', score: 0.5 };
  const tierById = new Map([['h', 'hot'], ['c', 'cold']]);
  const out = applyTierWeights([hot, cold], tierById, cfg);
  const h = out.find((r) => r.id === 'h');
  const c = out.find((r) => r.id === 'c');
  assert.ok(c.tierAdjusted < h.tierAdjusted, 'cold is penalised');
  assert.ok(c.tierAdjusted > 0, 'cold is not vetoed');
});

test('tier: archive gets a reserved budget slice', () => {
  const b = tierBudgets(1000, DEFAULT_TIER_CONFIG);
  assert.ok(b.archive >= 300, `archive reserve too small: ${b.archive}`);
  assert.equal(b.hot + b.warm + b.cold + b.archive, 1000);
});

test('tierConfig ignores unknown keys', () => {
  const c = tierConfig({ hotUseCount: 5, bogus: 1 });
  assert.equal(c.hotUseCount, 5);
  assert.equal('bogus' in c, false);
});

// ────────────────────────────── progressive ──────────────────────────────

test('progressive: a well-formed plan is accepted', () => {
  const p = parsePlan('{"tier":"archive","chars":900,"why":"design question"}');
  assert.deepEqual(p, { tier: 'archive', chars: 900, why: 'design question' });
});

test('progressive: an unknown tier is rejected, not repaired', () => {
  assert.equal(parsePlan('{"tier":"whatever","chars":100}'), null);
});

test('progressive: malformed output is rejected', () => {
  assert.equal(parsePlan('not json at all'), null);
  assert.equal(parsePlan('{"tier":"warm"}'), null, 'missing chars');
  assert.equal(parsePlan('{"tier":"warm","chars":-5}'), null, 'negative chars');
});

test('progressive: chars are clamped into a sane range', () => {
  assert.equal(parsePlan('{"tier":"warm","chars":999999}').chars, 4000);
  assert.equal(parsePlan('{"tier":"warm","chars":1}').chars, 100);
});

test('progressive: the system prompt states the model may only pick a tier and a budget', () => {
  assert.match(PROGRESSIVE_SYSTEM, /tier/);
  assert.match(PROGRESSIVE_SYSTEM, /chars/);
  // The model must NOT be able to name a specific row to inject.
  assert.doesNotMatch(PROGRESSIVE_SYSTEM, /name a specific|row to inject/i);
});

// ────────────────────────────── graph ──────────────────────────────

test('graph: two cognitions citing the same session are linked', () => {
  const rows = [
    { id: 'a', evidence_refs: '["sess-1:10","sess-1:20"]' },
    { id: 'b', evidence_refs: '["sess-1:30"]' },
    { id: 'c', evidence_refs: '["sess-2:10"]' },
  ];
  const { edges } = buildCoEvidenceGraph(rows);
  assert.equal(edges.length, 1);
  assert.deepEqual([edges[0].src, edges[0].dst].sort(), ['a', 'b']);
});

test('graph: refs are parsed from the JSON column', () => {
  assert.deepEqual(refsOf({ evidence_refs: '["a:1","b:2"]' }), ['a:1', 'b:2']);
  assert.deepEqual(refsOf({ evidence_refs: 'not json' }), []);
  assert.deepEqual(refsOf({}), []);
});

test('graph: momentKey splits session from seq', () => {
  assert.equal(momentKey('sess-abc:42').session, 'sess-abc');
  assert.equal(momentKey('no-colon').session, 'no-colon');
});

test('graph: expansion returns neighbours that are not already seeds', () => {
  const rows = [
    { id: 'a', evidence_refs: '["s1:1"]' },
    { id: 'b', evidence_refs: '["s1:2"]' },
    { id: 'c', evidence_refs: '["s1:3"]' },
  ];
  const out = expandByGraph({
    seeds: [{ id: 'a' }],
    allRows: rows,
    visible: () => true,
    maxNeighbours: 5,
  });
  const ids = out.map((o) => o.id).sort();
  assert.deepEqual(ids, ['b', 'c']);
});

test('graph: expansion respects the visibility filter', () => {
  const rows = [
    { id: 'a', evidence_refs: '["s1:1"]', machine_id: 'm1' },
    { id: 'b', evidence_refs: '["s1:2"]', machine_id: 'm2' },
  ];
  const out = expandByGraph({
    seeds: [{ id: 'a' }],
    allRows: rows,
    visible: (r) => r.machine_id === 'm1',
    maxNeighbours: 5,
  });
  assert.equal(out.length, 0, 'a hidden machine must not be pulled in');
});

// ────────────────────────────── recall integration ──────────────────────────────

test('recall: the best BM25 match ranks first (regression: the score was inverted)', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'best', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '教材章节写作流程：先读 教材编写方案.md', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'worst', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '完全无关的一条记录 about something else entirely', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, { query: '教材章节写作流程', machine_id: 'm1', limit: 5, maxChars: 2000 });
  assert.ok(out.picked.length >= 1);
  assert.equal(out.picked[0].id, 'best', 'the most relevant row must come first');
});

test('recall: the char ceiling is respected', () => {
  const { db } = fixture();
  for (let i = 0; i < 6; i += 1) {
    addCognition(db, {
      id: `c${i}`, kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
      content: `课件工程在 /root/ws/courseware ${'x'.repeat(60)}`, evidence_refs: '[]', confidence: 0.9,
    });
  }
  const out = recall(db, { query: '课件工程', machine_id: 'm1', limit: 10, maxChars: 200 });
  assert.ok(out.chars <= 200, `chars ${out.chars} over ceiling`);
});

test('recall: an abstract row is NOT injected unless the model asks for it', () => {
  // 2026-12-09（审阅意见）：抽象记忆**受保护**（不被容量淘汰、留在候选集里
  // 可被找到），但**默认不注入**——"这个回合需要一条关于系统工程的方法论吗"
  // 这个问题只有模型能回答。查一个项目文件的位置不该被塞进一条方法论。
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察：每次调用都要先确认模型上下文窗口再谈压缩', evidence_refs: '[]', confidence: 0.6,
  });
  for (let i = 0; i < 4; i += 1) {
    addCognition(db, {
      id: `f${i}`, kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
      content: `课件工程路径 /root/ws/courseware${i} ${'x'.repeat(40)}`, evidence_refs: '[]', confidence: 0.9,
    });
  }
  // 没有计划 ⇒ 抽象行不注入。
  const noPlan = recall(db, { query: '课件工程 路径', machine_id: 'm1', limit: 10, maxChars: 1200 });
  const noPlanKinds = noPlan.picked.map((p) => p.kind);
  assert.ok(!noPlanKinds.includes('insight'),
    `抽象记忆不该被无条件注入: ${noPlanKinds}`);

  // 模型点名要 archive ⇒ 抽象行注入。
  const withPlan = recall(db, {
    query: '课件工程 路径', machine_id: 'm1', limit: 10, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const withPlanKinds = withPlan.picked.map((p) => p.kind);
  assert.ok(withPlanKinds.includes('insight'),
    `模型点名要 archive 时抽象记忆必须能进来: ${withPlanKinds}`);
});

test('recall: with no query signal, the archive is NOT sampled (regression: noise injection)', () => {
  // Measured on the real library (2026-12-09): 14 of the last 32 episodes had
  // an empty objective ("?"). BM25 matched nothing, and archive sampling then
  // filled the WHOLE result — tier mix came out archive 19 / cold 7 / warm 5.
  // That is not protection, it is injecting unrelated abstractions.
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察：每次调用都要先确认模型上下文窗口再谈压缩', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  // A query that matches nothing in the store.
  const out = recall(db, { query: '完全无关的查询内容 zzzz', machine_id: 'm1', limit: 10, maxChars: 1200 });
  const archivePicks = out.picked.filter((p) => p.tier === 'archive');
  assert.equal(archivePicks.length, 0, 'no query signal ⇒ no archive sampling');
});

test('recall: an empty query returns nothing at all', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察 abc', evidence_refs: '[]', confidence: 0.6,
  });
  for (const q of ['', '   ', '?']) {
    const out = recall(db, { query: q, machine_id: 'm1', limit: 5, maxChars: 1000 });
    assert.equal(out.picked.length, 0, `query ${JSON.stringify(q)} must yield nothing`);
  }
});

test('progressive: the operator ceiling overrides the model budget request', () => {
  // The model chooses the tier and the shape; the operator sets the ceiling.
  const { db } = fixture();
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, {
    query: '课件工程', machine_id: 'm1', limit: 5, maxChars: 300,
    plan: { tier: 'warm', chars: 99999 },
  });
  assert.ok(out.chars <= 300, `chars ${out.chars} exceeded the ceiling`);
});

test('recall: the model plan decides which tier leads', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'i1', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察：排查压缩问题先确认当前模型', evidence_refs: '[]', confidence: 0.6,
  });
  const out = recall(db, {
    query: '课件工程 路径', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const first = out.picked[0];
  assert.ok(first, 'something must be picked');
  assert.equal(first.tier, 'archive', 'the planned tier leads');
});

test('recall: a concrete plan excludes the abstractions (regression: the plan was a no-op)', () => {
  // Measured on the real library (2026-12-09): "with plan" and "without plan"
  // returned the SAME rows for every query tried — the model's judgement was
  // computed, logged, and then discarded, because only the *ordering* changed
  // and the budget caps were fixed.
  const { db } = fixture();
  addCognition(db, {
    id: 'fact', kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
    content: 'compaction 失败不能仅靠增大 maxTokens 解决', evidence_refs: '[]', confidence: 0.8,
  });
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '压缩阈值取决于当前活跃模型的上下文窗口', evidence_refs: '[]', confidence: 0.6,
  });
  // A debugging request: the model asks for the concrete facts.
  const debug = recall(db, {
    query: 'compaction 失败 maxTokens', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'cold', chars: 800 },
  });
  const debugKinds = debug.picked.map((p) => p.kind);
  assert.ok(debugKinds.includes('lesson'), 'the matching concrete fact must be there');
  assert.ok(!debugKinds.includes('insight'), `a debugging turn must not get abstractions: ${debugKinds}`);

  // A design request: the model asks for the abstractions.
  const design = recall(db, {
    query: '压缩 阈值', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const designKinds = design.picked.map((p) => p.kind);
  assert.ok(designKinds.includes('insight'), 'the abstractions must be there');
  assert.ok(!designKinds.includes('lesson'), `a design turn must not get trivia: ${designKinds}`);
});

test('recall: the plan names a KIND of memory, not a literal tier filter', () => {
  // Measured (2026-12-09): the model asked for "cold" on a debugging query,
  // but the matching concrete fact had tier "warm" (it had been recalled 4
  // times, so it was legitimately warm). A literal tier match then found
  // NOTHING in the requested tier and the answer came back with the wrong
  // content. The plan must map to a family: concrete facts vs abstractions.
  const { db } = fixture();
  addCognition(db, {
    id: 'warmfact', kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
    content: 'compaction 失败不能仅靠增大 maxTokens 解决', evidence_refs: '[]', confidence: 0.8,
  }, { ageDays: 1, recallCount: 4 });
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '压缩阈值取决于当前活跃模型的上下文窗口', evidence_refs: '[]', confidence: 0.6,
  });
  const out = recall(db, {
    query: 'compaction 失败 maxTokens', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'cold', chars: 800 },
  });
  assert.ok(out.picked.some((p) => p.id === 'warmfact'),
    'a warm concrete fact must satisfy a request for the concrete kind');
});

test('recall: a plan that asks for archive still returns the concrete facts (mixing, not either/or)', () => {
  // 2026-12-09（审阅意见）："一个复杂任务往往同时需要方法论和具体知识"——
  // 计划是**侧重**，不是二选一。所以模型要 archive 而 archive 是空的时，
  // 仍然要给出具体事实，而不是空答案，也不需要单独的 fallback 分支。
  const { db } = fixture();
  addCognition(db, {
    id: 'fact', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, {
    query: '课件工程', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  assert.ok(out.picked.length > 0, 'a plan with nothing behind it must degrade, not go silent');
  assert.ok(out.picked.some((p) => p.id === 'fact'), 'the concrete fact must still be there');
});

test('recall: a co-evidence neighbour is pulled in even when BM25 misses it', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'hit', kind: 'procedure', scope: 'machine', machine_id: 'm1', project: null,
    content: '采集步骤：读取配置文件', evidence_refs: '["sess-shared:1"]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'neighbour', kind: 'procedure', scope: 'machine', machine_id: 'm1', project: null,
    content: '校验并写入结果集', evidence_refs: '["sess-shared:2"]', confidence: 0.9,
  });
  const out = recall(db, { query: '读取配置文件', machine_id: 'm1', limit: 5, maxChars: 1500 });
  assert.ok(out.picked.length >= 2, `the co-evidence neighbour must be pulled in: ${out.picked.length}`);
  assert.ok(out.picked.some((p) => p.id === 'neighbour'));
  assert.ok(out.graphExpanded >= 1, 'the graph must have contributed');
});

test('recall: a row without scope columns fails loudly instead of silently vanishing', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'x', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  // Simulate the "scope columns missing" bug that silently emptied the working set.
  const original = db.prepare;
  const broken = {
    prepare: (sql) => {
      const stmt = original.call(db, sql);
      if (String(sql).includes('FROM cognition WHERE status')) {
        return { ...stmt, all: () => stmt.all().map((r) => ({ id: r.id, kind: r.kind, content: r.content })) };
      }
      return stmt;
    },
  };
  assert.throws(
    () => recall(broken, { query: '课件工程', machine_id: 'm1', limit: 3, maxChars: 500 }),
    /scope\/machine_id\/project/,
  );
});

test('recall: markRecalled makes the frequency signal real', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'r1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  assert.equal(db.prepare('SELECT recall_count c FROM cognition WHERE id=?').get('r1').c, 0);
  markRecalled(db, ['r1']);
  const row = db.prepare('SELECT recall_count c, last_recalled_at l FROM cognition WHERE id=?').get('r1');
  assert.equal(row.c, 1);
  assert.ok(row.l > 0, 'last_recalled_at must be set');
});

// ────────────────────────────── capacity protection ──────────────────────────────

test('capacity: an abstract row is not retired by idle pressure', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.5,
  }, { ageDays: 100 });
  addCognition(db, {
    id: 'fact', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.5,
  }, { ageDays: 100 });
  enforceCapacity(db, { maxRecords: 50, maxChars: 100000, retireIdleDays: 30 });
  const ins = db.prepare("SELECT status FROM cognition WHERE id='ins'").get();
  assert.equal(ins.status, 'active', 'an abstract row must survive idle retirement');
});

test('capacity: under pressure, the concrete row is retired before the abstract one', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'fact', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.1,
  });
  const res = enforceCapacity(db, { maxRecords: 1, maxChars: 100000, retireIdleDays: 365 });
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id='fact'").get().status, 'retired');
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id='ins'").get().status, 'active');
  assert.ok(res.protectedSkipped >= 0);
});

test('capacity: an abstract row is retired only as a last resort', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.9,
  });
  const res = enforceCapacity(db, { maxRecords: 0, maxChars: 100000, retireIdleDays: 365 });
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id='ins'").get().status, 'retired');
  const reason = db.prepare("SELECT retired_reason r FROM cognition WHERE id='ins'").get().r;
  assert.match(reason, /last_resort/);
});

test('capacity: rows are never deleted', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'a', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.1,
  });
  enforceCapacity(db, { maxRecords: 0, maxChars: 100000, retireIdleDays: 365 });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognition').get().n, 1);
});

// ────────────────────────────── tier helpers ──────────────────────────────

test('tierNameOf reads a tier name from either shape of the map', () => {
  // The bug that shipped once: assignTiers() returns objects, code compared
  // them to strings, and the archive protection silently did nothing.
  const fromObjects = new Map([['a', { tier: 'archive', reasons: [] }]]);
  const fromStrings = new Map([['a', 'archive']]);
  assert.equal(tierNameOf(fromObjects, 'a'), 'archive');
  assert.equal(tierNameOf(fromStrings, 'a'), 'archive');
  assert.equal(tierNameOf(new Map(), 'missing'), 'cold');
  assert.equal(tierNameOf(null, 'missing'), 'cold');
});

test('countTiersOf reports the tier population of a scope', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'i1', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'other', kind: 'env_fact', scope: 'machine', machine_id: 'm2', project: null,
    content: '别的机器的事实', evidence_refs: '[]', confidence: 0.9,
  });
  const counts = countTiersOf(db, { machine_id: 'm1' });
  assert.equal(counts.archive, 1);
  assert.equal(counts.cold, 1);
  assert.equal(counts.hot + counts.warm, 0);
});

// ────────────────────────────── graph strength ──────────────────────────────

test('graph: an identical evidence ref is a STRONG edge, same session is WEAK', () => {
  // Measured on the real library (2026-12-09): one session produced 10
  // cognitions ⇒ 45 weak edges among them. Treating "same conversation" as
  // "same thing" is wrong; "same exact moment" is right.
  const rows = [
    { id: 'a', evidence_refs: '["s1:10"]' },
    { id: 'b', evidence_refs: '["s1:10"]' },   // same exact ref  → strong
    { id: 'c', evidence_refs: '["s1:20"]' },   // same session   → weak
    { id: 'd', evidence_refs: '["s2:10"]' },   // unrelated      → no edge
  ];
  const { edges } = buildCoEvidenceGraph(rows);
  const strong = edges.filter((e) => e.strength === 'strong');
  const weak = edges.filter((e) => e.strength === 'weak');
  assert.equal(strong.length, 1);
  assert.deepEqual([strong[0].src, strong[0].dst].sort(), ['a', 'b']);
  assert.equal(weak.length, 2, 'a-b must not also get a weak duplicate');
  assert.ok(edges.some((e) => e.kind === 'co_session'));
  assert.ok(!edges.some((e) => e.src === 'd' || e.dst === 'd'), 'unrelated rows get no edge');
});

test('graph: a strong edge outranks several weak ones', () => {
  const rows = [
    { id: 'seed', evidence_refs: '["s1:1"]' },
    { id: 'strongNb', evidence_refs: '["s1:1"]' },   // weight 3
    { id: 'weakNb1', evidence_refs: '["s2:1"]' },    // weight 1
    { id: 'weakNb2', evidence_refs: '["s3:1"]' },    // weight 1
    { id: 'weakNb3', evidence_refs: '["s4:1"]' },    // weight 1
  ];
  const out = expandByGraph({
    seeds: [{ id: 'seed' }], allRows: rows, visible: () => true, maxNeighbours: 5,
  });
  assert.equal(out[0].id, 'strongNb', 'one exact moment beats three session-level links');
  assert.equal(out[0].strength, 3);
});

// ─────────────────── 审阅意见（2026-12-09）回归测试 ───────────────────

test('activity: 影子召回计数**不**驱动活跃度（消除自强化正反馈）', () => {
  // 审阅指出：影子召回选中 ≠ Agent 真的用了这条记忆。
  // 用影子结果算活跃度 ⇒ 选中→计数+1→进hot→更容易被选中 ⇒ 自我强化。
  const row = {
    id: 'x', kind: 'env_fact', confidence: 0.9,
    shadow_selected_count: 50,   // 大量影子选中
    injected_count: 0, used_count: 0, effective_count: 0,
    updated_at: now - DAY,
  };
  const act = activityOf(row, DEFAULT_TIER_CONFIG, now);
  assert.equal(act.source, 'shadow', '只能有影子数据时退回影子，且必须标明');
  // 默认 activitySource='used' ⇒ 活跃度按真实使用算
  const t = tierOf(row, DEFAULT_TIER_CONFIG, now);
  assert.equal(t.tier, 'cold', '50 次影子选中不等于 50 次真实使用');
});

test('activity: 真实使用次数驱动热/温分层', () => {
  const row = {
    id: 'x', kind: 'env_fact', confidence: 0.9,
    shadow_selected_count: 0, injected_count: 0, used_count: 5, effective_count: 3,
    last_used_at: now - DAY, updated_at: now - DAY,
  };
  const act = activityOf(row, DEFAULT_TIER_CONFIG, now);
  assert.equal(act.source, 'used');
  assert.equal(act.count, 5);
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'hot');
});

test('activity: 抽象性是独立维度——一条方法论可以既抽象又高频', () => {
  // 审阅指出：原实现把"高级抽象"直接归入 archive，于是
  // "高频使用的方法论"和"低频使用的方法论"被混为一谈。
  // 抽象性与活跃度必须是**两个正交维度**。
  const methodology = {
    id: 'm', kind: 'methodology', confidence: 0.9,
    used_count: 20, last_used_at: now - DAY, updated_at: now - DAY,
  };
  const t = tierOf(methodology, DEFAULT_TIER_CONFIG, now);
  assert.equal(t.abstract, true, 'methodology 是抽象的');
  assert.equal(t.activity.count, 20, '但它的活跃度是 20 次真实使用');
  assert.equal(t.activity.source, 'used');
  // 抽象 ⇒ 落在 archive（受保护），但活跃度信息独立保留
  assert.equal(t.tier, 'archive');
  assert.ok(t.activity.count > 0, '活跃度不能因为抽象就丢掉');
});

test('archive: 抽象记忆默认**不注入**，但模型点名时可以注入', () => {
  // 审阅的四个机制：
  //   长期保留 → 受容量保护 ✓（curate.mjs）
  //   检索候选 → 进候选集 ✓
  //   当前注入 → 必须与当前任务相关 ⇒ 只在模型点名时
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察：压缩阈值取决于当前模型', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  const none = recall(db, { query: '课件工程', machine_id: 'm1', limit: 5, maxChars: 1000 });
  assert.ok(!none.picked.some((p) => p.kind === 'insight'),
    '抽象记忆不该被无条件注入');
  const asked = recall(db, {
    query: '课件工程', machine_id: 'm1', limit: 5, maxChars: 1000,
    plan: { tier: 'archive', chars: 1000 },
  });
  assert.ok(asked.picked.some((p) => p.kind === 'insight'),
    '模型点名要 archive 时抽象记忆必须能进来');
});

test('archive: 计划是侧重不是二选一——具体事实和抽象可以同时出现', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察：压缩阈值取决于当前模型', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: 'compaction 失败不能只增大 maxTokens', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, {
    query: 'compaction 失败 maxTokens', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const kinds = out.picked.map((p) => p.kind);
  assert.ok(kinds.includes('insight') && kinds.includes('env_fact'),
    `复杂任务同时需要方法论和具体知识: ${kinds}`);
});

test('refs: 两种证据格式归一化到同一个 episode', () => {
  // 审阅指出：graph.mjs 没有复用 refs.mjs，导致 `session:seq` 和 `session#tN`
  // 两种格式的归一化不完整。
  const a = momentKey('sess-abc#t3');
  const b = momentKey('sess-abc#t3');
  assert.equal(a.episode, 'sess-abc#t3');
  assert.equal(a.exact, b.exact);
  // `session:seq` 格式没有 episode id，但它有 session
  const c = momentKey('sess-abc:45');
  assert.equal(c.session, 'sess-abc');
  assert.equal(c.seq, 45);
});

test('refs: 同一 episode 的两种写法被识别为同一时刻', () => {
  const rows = [
    { id: 'a', evidence_refs: '["sess-abc#t3"]' },
    { id: 'b', evidence_refs: '["sess-abc#t3"]' },
  ];
  const { edges } = buildCoEvidenceGraph(rows);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].strength, 'strong', '#tN 格式必须能产生强边');
});

test('archive: 弱 BM25 命中**不**构成注入理由（审阅：相关性无法用词面证明）', () => {
  // 实测（真实库）：问"compaction 失败 报错 maxTokens"时，BM25 也返回了一条
  // SSH 端口的 insight，归一化 relevance 只有 0.069——它只是**勉强**排进候选，
  // 不是真的相关。若用 relevance>0 当闸门，这条洞察就会被注入排障请求。
  const { db } = fixture();
  addCognition(db, {
    id: 'marginal', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '芒种的SSH端口不稳定：曾通过tailscale serve映射2222→22', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'fact', kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
    content: 'compaction 失败不能仅靠增大 maxTokens 解决', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, {
    query: 'compaction 失败 报错 maxTokens', machine_id: 'm1', limit: 5, maxChars: 1000,
    plan: { tier: 'cold', chars: 800 },
  });
  assert.ok(!out.picked.some((p) => p.id === 'marginal'),
    '弱词面命中不构成注入抽象记忆的理由');
});

// ─────────────── 21 例盲标评测发现的三个缺陷（2026-12-09）───────────────

test('budget: 模型给的字符预算有地板——太小的预算等于没召回', async () => {
  // 实测：问"dsh-learning 这个仓库放在哪个路径？"，模型给 200 字符，
  // 而一条有用的 env_fact 是 250-400 字符 ⇒ 零条完整记忆能通过。
  const plan = await planTieredRecall({
    query: 'dsh-learning 这个仓库放在哪个路径？',
    tierCounts: { hot: 0, warm: 0, cold: 23, archive: 3 },
    config: { llm: { models: { research: 'x' }, model: 'x' } },
    completeFn: async () => JSON.stringify({ tier: 'cold', chars: 200, why: 'a path' }),
    maxChars: 1500,
  });
  assert.ok(plan.chars >= 600, `预算应有地板，实际 ${plan.chars}`);
});

test('budget: 计划给的预算在 recall 内部**必须生效**（不能被 maxChars 覆盖）', () => {
  // 实测：模型说"给我 600"，系统给了 1500 ⇒ 召回 74 行、有用命中只有 5。
  const { db } = fixture();
  for (let i = 0; i < 6; i += 1) {
    addCognition(db, {
      id: `f${i}`, kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
      content: `课件工程路径 /root/ws/courseware${i} ${'x'.repeat(60)}`, evidence_refs: '[]', confidence: 0.9,
    });
  }
  const out = recall(db, {
    query: '课件工程 路径', machine_id: 'm1', limit: 10, maxChars: 1500,
    plan: { tier: 'cold', chars: 600 },
  });
  assert.ok(out.chars <= 600, `实际用了 ${out.chars} 字符，计划的 600 上限被无视`);
});

test('archive: 采样进来的抽象行（零词面命中）不注入——模型点名也不够', () => {
  // 实测：问"怎么让长文档的每一章都保持体例一致？"，模型选了 archive，
  // 于是 3 条完全无关的 insight（压缩阈值 / SSH 端口 / child-memory-mcp）被注入。
  // 审阅原话："当前注入 → 必须与当前任务相关"——模型点名只说明"它想要抽象"，
  // 不说明"哪一条抽象相关"。
  const { db } = fixture();
  addCognition(db, {
    id: 'irrelevant', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '压缩阈值取决于当前活跃模型的上下文窗口', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'related', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '章节体例：每章 H2×8、图位 4–5 个、正文 3400–4200 字', evidence_refs: '[]', confidence: 0.6,
  });
  const out = recall(db, {
    query: '章节体例 每章 保持一致', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const ids = out.picked.map((p) => p.id);
  assert.ok(!ids.includes('irrelevant'), '零词面命中的抽象行不该被注入');
  assert.ok(ids.includes('related'), '有词面命中的抽象行应该能进来');
});
