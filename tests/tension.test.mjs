/**
 * 张力检测的测试（2026-12-08，统一判据）。
 *
 * 旧版测的是措辞层启发式（`heuristicConflict`）。2026-12-08 换成与 CI 侧
 * **同一套判据**：角色（肯定面/否定面）+ 词面重叠度区间 + 同题。
 *
 * 关键约束（来自 CI 侧 20 条人工标注评测集的统计结论）：
 * - **越像越不是张力**：真张力重叠度 0.20~0.28，"语义重复/版本迭代"普遍 >= 0.30
 * - 角色相反只是**必要条件**，不充分——还要同题
 * - 路径前缀会让两条不相干的认知看起来很像 → 相似度前要做路径归一化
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
  similarity,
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

test('角色由 counterexamples 决定（不是 kind，也不是措辞）', () => {
  assert.equal(roleOf({ counterexamples: null }), 'pos');
  assert.equal(roleOf({ counterexamples: 'counterexample: searched for X' }), 'neg');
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

test('同角色 → 不是张力', () => {
  const rows = [
    { id: 'n1', content: '承接集中在特定价位', counterexamples: null },
    { id: 'n2', content: '承接集中在特定价位附近', counterexamples: null },
  ];
  assert.equal(tensionPairs(rows).length, 0, '同角色不该判为张力');
});

test('同题 + 角色相反 → 张力', () => {
  const db = store();
  add(db, 'n1', '承接集中在特定价位：存在价格敏感区间');
  add(db, 'n2', '承接不是均匀分布：存在价格敏感区间',
      { counterexamples: 'counterexample: searched for the opposite outcome' });
  const cands = unifiedTensionCandidates(db,
    '承接不是均匀分布：存在价格敏感区间',
    { scope: 'user', new_counterexamples: 'counterexample: searched for the opposite outcome' });
  assert.ok(cands.length >= 1, `同题且角色相反应检出张力，实际 ${JSON.stringify(cands)}`);
  db.close();
});
