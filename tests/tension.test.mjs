/**
 * 张力检测的测试（2026-12-08，语义反转后）。
 *
 * ## 语义变更
 *
 * 旧版：程序用"极性相反"（有 counterexamples → 否定面）判定**矛盾**。
 *
 * 审阅批评（成立）："一条认识具备反例和适用边界，恰恰可能说明它是一条更加
 * 成熟的认识，而不意味着它与其他认识构成矛盾。同样，一个 hypothesis 也可能是
 * 肯定性的假设。"
 *
 * 现在：程序只挑出**同题、值得放在一起比较**的认知对；
 * **是否真的矛盾，由模型判断**（见 learner/reconstruct.mjs）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '../store/db.mjs';
import {
  normalizeForSimilarity,
  roleOf,
  searchTopicOf,
  themeOf,
  tensionPairs,
  unifiedTensionCandidates,
} from '../learner/tension.mjs';

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-tension-'));
  return openStore(join(dir, 'a.db'));
}

function add(db, id, content, { counterexamples = null, scope = 'user' } = {}) {
  db.prepare(
    `INSERT INTO cognition(id, kind, scope, machine_id, project, content, evidence_refs,
       counterexamples, related, supersedes, status, revision, confidence, created_at,
       updated_at, last_recalled_at, recall_count, retired_reason, origin)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, 'lesson', scope, null, null, content, '[]', counterexamples, null, null,
        'active', 1, 0.7, Date.now(), Date.now(), null, 0, null, 'induction');
  return id;
}

test('边界信息标记（不再表示矛盾）', () => {
  const plain = { content: '承接集中在特定价位', counterexamples: null };
  const bounded = { content: '承接集中在特定价位', counterexamples: 'counterexample: searched for the opposite outcome' };
  assert.equal(roleOf(plain), 'plain');
  assert.equal(roleOf(bounded), 'has_boundary_info');
});

test('路径归一化：路径字面量被换掉，留结构签名', () => {
  const a = 'Project103 root is D:\\qjc\\deepseek-harness\\project\\103';
  const na = normalizeForSimilarity(a);
  assert.ok(!na.includes('deepseek-harness\\project\\103'),
    `路径字面量应被归一化，实际 ${na}`);
  assert.ok(na.includes('<PATH:'), '应留下路径结构签名');
});

test('题面主题：剥掉版本标记与引号', () => {
  assert.equal(themeOf('承接有价格敏感区间，不是均匀分布（v3）：承接不是均匀分布'),
    '承接有价格敏感区间，不是均匀分布');
});

test('检索主题可抽出', () => {
  const topic = searchTopicOf({
    counterexamples: 'counterexample: searched for a case where the opposite failed',
  });
  assert.ok(topic.length > 0, '应抽出检索主题');
});

test('同题的认知对进候选（矛盾与否交给模型）', () => {
  const rows = [
    { id: 'n1', content: '承接集中在特定价位', counterexamples: null },
    { id: 'n2', content: '承接集中在特定价位附近', counterexamples: null },
  ];
  assert.ok(tensionPairs(rows, { min_overlap: 0.0, max_overlap: 1.0, same_topic_min: 0.0 }).length >= 1,
    '同题的认知对应该进候选，交给模型判断');
});

test('同题候选能通过统一入口拿到', () => {
  const db = store();
  add(db, 'n1', '承接集中在特定价位：存在价格敏感区间');
  add(db, 'n2', '承接不是均匀分布：存在价格敏感区间',
      { counterexamples: 'counterexample: searched for the opposite outcome' });
  const cands = unifiedTensionCandidates(db,
    '承接不是均匀分布：存在价格敏感区间',
    { scope: 'user', new_counterexamples: 'counterexample: searched for the opposite outcome' });
  assert.ok(cands.length >= 1, `同题候选应被检出，实际 ${JSON.stringify(cands)}`);
  db.close();
});
