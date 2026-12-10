/**
 * 认知重构触发器（2026-12-08）。
 *
 * 与 CI 侧 `tests/test_v3_reconstruct.py` **同一套判据**。
 *
 * 锁住分工原则：**程序提供事实，模型决定方向**。
 * - 程序只给事实（张力、未消解张力、认知内容、聚集），不排序不打分
 * - 模型输出必须通过校验：缺 new_question / how_to_check 就不算合格的框架
 * - **零张力时也要能跑**——dsl 当前没有张力信号，但"一个重大现象就足以
 *   推动认知突破"，触发器不能因为没有张力就拒绝工作
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openStore } from '../store/db.mjs';
import {
  RECONSTRUCTION_PROMPT,
  researchReconstruction,
  buildPrompt,
  frameworkBoundary,
  frameworkClaim,
  gatherFacts,
  parseProposal,
  persistFramework,
  validateProposal,
} from '../learner/reconstruct.mjs';

function mockLlm(payload) {
  return (prompt) => {
    assert.ok(prompt.includes('张力'), '提示词要带上事实');
    return [JSON.stringify(payload), { total_tokens: 50 }];
  };
}


test('材料齐全：四类都在（审阅要求）', () => {
  // 2026-12-08 按审阅意见：原来只返回 {tension_count, clusters, cognition_count}，
  // 张力为 0 时模型**看不到任何内容**——没有材料就不可能自主发现重构信号。
  const db = openStore(':memory:', { readonly: false });
  const facts = gatherFacts(db);
  for (const key of ['experiences', 'cognitions', 'troubles', 'compare']) {
    assert.ok(Array.isArray(facts[key]), `材料缺 ${key}`);
  }
  assert.equal(typeof facts.cognition_count, 'number');
  assert.ok(Array.isArray(facts.clusters));
  db.close();
});

test('现有认知要进材料（而不是只给一个计数）', () => {
  const db = openStore(':memory:', { readonly: false });
  db.prepare(
    `INSERT INTO cognition(id, kind, scope, machine_id, project, content, evidence_refs,
       counterexamples, related, supersedes, status, revision, confidence, created_at,
       updated_at, last_recalled_at, recall_count, retired_reason, origin)
     VALUES('c1','lesson','user',NULL,NULL,'承接集中在特定价位','[]',NULL,NULL,NULL,
       'active',1,0.6,?,?,NULL,0,NULL,'induction')`,
  ).run(Date.now(), Date.now());
  const facts = gatherFacts(db);
  assert.ok(facts.cognitions.length >= 1, '认知必须进材料');
  assert.equal(facts.cognitions[0].content, '承接集中在特定价位');
  db.close();
});

test('零张力时也能跑（dsl 现状）', () => {
  const db = openStore(':memory:', { readonly: false });
  const facts = gatherFacts(db);
  assert.equal(facts.compare_count, 0);
  const proposal = parseProposal(mockLlm({
    should_reconstruct: true,
    direction: '把反复失败的采集问题看作信号可辨识度问题',
    reason: '同一堵墙撞了很多次',
    borrowed_from: '信号检测中的信噪比',
    new_question: '当前采集链的可辨识度下界是多少？',
    how_to_check: '用重复采集的方差估计噪声下界',
  })(buildPrompt(facts))[0]);
  assert.ok(proposal, '应能解析出提案');
  assert.deepEqual(validateProposal(proposal), []);
  db.close();
});

test('缺 new_question 的提案被拒', () => {
  const proposal = { should_reconstruct: true, direction: 'x', reason: 'y',
                     borrowed_from: 'z', new_question: '', how_to_check: 'w' };
  const problems = validateProposal(proposal);
  assert.ok(problems.length > 0);
  assert.ok(problems.some((x) => x.includes('new_question')));
});

test('缺 how_to_check 的提案被拒', () => {
  const proposal = { should_reconstruct: true, direction: 'x', reason: 'y',
                     borrowed_from: 'z', new_question: 'q', how_to_check: '' };
  const problems = validateProposal(proposal);
  assert.ok(problems.some((x) => x.includes('how_to_check')));
});

test('模型可以判断"不必重构"', () => {
  const proposal = { should_reconstruct: false, direction: '', reason: '张力只是边界清晰',
                     borrowed_from: '', new_question: '', how_to_check: '' };
  assert.deepEqual(validateProposal(proposal), []);
});

test('framework 落库只能是 candidate', () => {
  const db = openStore(':memory:', { readonly: false });
  const r = persistFramework(db, {
    should_reconstruct: true,
    direction: '把承接看作价格敏感的需求曲线',
    reason: '前提错了',
    borrowed_from: '经济学中的需求弹性',
    new_question: '承接强度对价格的敏感度函数形状是什么？',
    how_to_check: '用 pm/am 分段数据拟合斜率',
  }, {
    // ⚠️ 2026-12-10（用户审阅 §5-3）：框架现在走**标准写入路径**
    // （applyCandidate），而那条路径**要求有证据**（no_evidence ⇒ rejected）。
    //
    // 这不是新限制 —— 是把原来被绕过的规则补上了：
    // 裸 INSERT 时框架可以没有证据就入库（而且不进 FTS，永远搜不到）。
    evidenceRefs: ['session-abc:12'],
  });
  assert.equal(r.action, 'inserted');
  const row = db.prepare('SELECT kind, status, origin, content FROM cognition WHERE id = ?').get(r.id);
  assert.equal(row.kind, 'framework');
  assert.equal(row.status, 'candidate', '重构产出不能直接 active');
  // 2026-12-09（审阅意见）：origin **不再硬编码成 'analogy'**。
  // 这个提案没有声明 origin ⇒ 默认 induction（我们的经历归纳而来）。
  // "框架天然是类比"正是 2026-12-07 已推翻的那条错误对应。
  assert.equal(row.origin, 'induction', 'origin 未声明时默认 induction，不是硬编码 analogy');
  assert.ok(row.content.includes('需求弹性'));
  assert.ok(row.content.includes('新问题'));
  db.close();
});

test('framework 的 origin 由模型声明，不硬编码', () => {
  const db = openStore(':memory:', { readonly: false });
  const base = {
    should_reconstruct: true,
    direction: '把承接看作价格敏感的需求曲线',
    reason: '前提错了',
    borrowed_from: '经济学中的需求弹性',
    new_question: '承接强度对价格的敏感度函数形状是什么？',
    how_to_check: '用 pm/am 分段数据拟合斜率',
    evidence: ['sess-1:12'],
  };
  // ⚠️ 2026-12-10（用户审阅 §5-3）：框架落库走标准闸门 ⇒ **必须有证据**
  // （原来这里是裸 INSERT，绕过闸门，且 FTS 索引也没写）。
  // 模型声明 analogy ⇒ 落库就是 analogy
  const r1 = persistFramework(db, { ...base, origin: 'analogy' });
  assert.equal(db.prepare('SELECT origin FROM cognition WHERE id=?').get(r1.id).origin, 'analogy');
  // 模型声明 induction（哪怕 kind 是 framework）⇒ 落库就是 induction
  //
  // ⚠️ 2026-12-10：框架落库改走 `applyCandidate`（标准闸门）⇒ **近重复会被强化**
  // 而不是新建。所以下面两次用**不同的 direction**（不同内容 ⇒ 不近重复），
  // 否则第二次会被强化到第一次那一行上，origin 仍是 analogy。
  const r2 = persistFramework(db, {
    ...base, origin: 'induction', direction: '把承接看作数量约束下的均衡价格',
  });
  assert.equal(db.prepare('SELECT origin FROM cognition WHERE id=?').get(r2.id).origin, 'induction');
  // 声明了非法值 ⇒ 退回默认 induction，不写脏值
  const r3 = persistFramework(db, {
    ...base, origin: 'bogus', direction: '把承接看作库存周期的映射',
  });
  assert.equal(db.prepare('SELECT origin FROM cognition WHERE id=?').get(r3.id).origin, 'induction');
  db.close();
});


test('研究循环：模型可以先查工具再下结论', async () => {
  // 2026-12-08 按审阅意见：重构不能是"一次提示词调用"——
  // 模型必须能自主查询、联想、否定、修订。
  const db = openStore(':memory:', { readonly: false });
  let turn = 0;
  const mockComplete = async () => {
    turn += 1;
    if (turn === 1) {
      return { text: JSON.stringify({ calls: [{ tool: 'stats', args: {} }] }), usage: null };
    }
    return {
      text: JSON.stringify({ conclude: {
        should_reconstruct: true, direction: 'd', reason: 'r', borrowed_from: 'b',
        new_question: 'q', how_to_check: 'h', trouble: 't',
      } }),
      usage: null,
    };
  };
  const stats = await researchReconstruction(
    db, { llm: { providers: {}, providerByTier: {}, models: {} } },
    { compare: [], clusters: [], cognition_count: 0, cognitions: [], experiences: [], troubles: [] },
    { rounds: 2, callsPerSeed: 4, completeFn: mockComplete },
  );
  assert.equal(stats.toolCalls, 1, '第 1 轮的工具调用要真的执行');
  assert.equal(stats.calls, 2, '第 2 轮拿证据后下结论');
  assert.equal(stats.proposal.should_reconstruct, true);
  assert.deepEqual(stats.problems, []);
  db.close();
});

test('研究循环：两种输出形状都认', async () => {
  const db = openStore(':memory:', { readonly: false });
  // neon 实测倾向直接给 {"should_reconstruct": ...}，不带 conclude 包装。
  const mockComplete = async () => ({
    text: JSON.stringify({ should_reconstruct: false, reason: '现在不必抽象' }),
    usage: null,
  });
  const stats = await researchReconstruction(
    db, { llm: { providers: {}, providerByTier: {}, models: {} } },
    { compare: [], clusters: [], cognition_count: 0, cognitions: [], experiences: [], troubles: [] },
    { rounds: 1, callsPerSeed: 2, completeFn: mockComplete },
  );
  assert.equal(stats.proposal.should_reconstruct, false);
  assert.deepEqual(stats.problems, [], '不重构也要给出理由——给了就不算问题');
  db.close();
});

test('研究循环：预算耗尽要如实标记，不假装成功', async () => {
  const db = openStore(':memory:', { readonly: false });
  const mockComplete = async () => ({ text: 'not json', usage: null });
  const stats = await researchReconstruction(
    db, { llm: { providers: {}, providerByTier: {}, models: {} } },
    { compare: [], clusters: [], cognition_count: 0, cognitions: [], experiences: [], troubles: [] },
    { rounds: 1, callsPerSeed: 2, completeFn: mockComplete },
  );
  assert.deepEqual(stats.problems, ['research_budget_exhausted']);
  assert.equal(stats.proposal, null, '没有提案就不能说有提案');
  db.close();
});
