/**
 * 认知线索作为**研究种子**的测试（方案 §5-2 的消费侧）。
 *
 * 写进去只是第一步。线索要真的变成研究材料，才不是"只写不读"的坟场。
 *
 * 这里守三条：
 * 1. 线索能进研究种子的配额，但**预算很小**（不让未验证材料挤掉真实失败）
 * 2. 研究**出了**认知 ⇒ 线索被吸收（merged）
 *    研究**没出**结论 ⇒ 线索暂缓（deferred），不是丢弃
 * 3. 种子的正文必须明确告诉模型"这是未验证的线索，不是证据"
 *    ——否则模型会拿一条联想当根据，产出一条看似有据的认识。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, insertNote, getNote } from '../store/db.mjs';
import { selectSeeds, renderSeedForTest, runResearch } from '../learner/research.mjs';

function fixture() {
  const db = openStore(':memory:', { readonly: false });
  // 一个失败 episode，让选种有真实失败可挑（否则种子全被 open_sample 占满）。
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, evidence_refs, raw_bytes, signal)
     VALUES('ep_1','s1','M','proj-x',?,?,'做 X','[]','失败','failed','["s1:1"]',0,'turn_end:error')`,
  ).run(Date.now() - 1000, Date.now());
  return db;
}

/** 与 tests/research.test.mjs 同形的最小配置（只需要 llm 形状对）。 */
const cfg = {
  llm: { maxPromptChars: 14_000, models: { research: 'strong-model' }, model: 'flash' },
  researchRounds: 0, researchCallsPerSeed: 2, researchEvidenceChars: 1000,
  researchSeedsPerRun: 1, researchOpenSampleRatio: 40, researchForeignSeeds: 0,
  researchNoteSeeds: 1,
};

test('线索能进研究种子，但预算很小', () => {
  const db = fixture();
  for (let i = 0; i < 5; i += 1) {
    insertNote(db, {
      machine_id: 'M', project: 'proj-x',
      question: `问题 ${i}`, content: `想法 ${i}`,
    });
  }
  const seeds = selectSeeds(db, { n: 6, noteSeeds: 1, respectHistory: false });
  const noteSeeds = seeds.filter((s) => s.kind === 'note');
  assert.equal(noteSeeds.length, 1, '默认只研究 1 条线索');
  assert.ok(seeds.length <= 7, '线索种子不撑爆总配额');
  db.close();
});

test('noteSeeds:0 时线索完全不出场', () => {
  const db = fixture();
  insertNote(db, { machine_id: 'M', project: 'proj-x', question: 'q', content: 'c' });
  const seeds = selectSeeds(db, { n: 6, noteSeeds: 0, respectHistory: false });
  assert.equal(seeds.filter((s) => s.kind === 'note').length, 0);
  db.close();
});

test('已研究的线索不被重复选中（冷却）', () => {
  const db = fixture();
  const rec = { machine_id: 'M', project: 'proj-x', question: 'q', content: 'c' };
  const note = insertNote(db, rec);
  // 假装昨晚研究过
  db.prepare(
    `INSERT INTO research_trail(at, seed_kind, seed_ref, round, conclusion)
     VALUES(?, 'note', ?, 0, 'NOTHING')`,
  ).run(Date.now(), note.id);
  const seeds = selectSeeds(db, { n: 6, noteSeeds: 1, respectHistory: true });
  assert.equal(seeds.filter((s) => s.kind === 'note').length, 0);
  db.close();
});

test('种子正文明确标注"未验证的线索，不是证据"', () => {
  const db = fixture();
  insertNote(db, {
    machine_id: 'M', project: 'proj-x',
    question: '为什么第 1 步没有记忆',
    content: 'query 读 surface，而用户消息还没落盘',
  });
  const seeds = selectSeeds(db, { n: 6, noteSeeds: 1, respectHistory: false });
  const seed = seeds.find((s) => s.kind === 'note');
  assert.ok(seed, '应该选出一条线索种子');
  const text = renderSeedForTest(seed);
  assert.ok(text.includes('为什么第 1 步没有记忆'), '要带上原始问题');
  assert.ok(text.includes('unverified'), '必须标注未验证');
  assert.ok(/NOT evidence/i.test(text), '必须说明不是证据');
  db.close();
});

test('研究出了认知 ⇒ 线索被吸收（merged）', async () => {
  const db = fixture();
  const note = insertNote(db, {
    machine_id: 'M', project: 'proj-x', question: 'q', content: 'c',
  });
  const completeFn = async () => JSON.stringify({
    conclude: {
      type: 'NEW_COGMENT', kind: 'insight', scope: 'machine', confidence: 0.7,
      content: '一条从线索里长出来的认识，足够长以便通过闸门',
      evidence: ['s1:1'],
    },
  });
  const stats = await runResearch(db, cfg, {
    seeds: 1, noteSeeds: 1, completeFn, respectHistory: false,
  });
  assert.ok(stats.noteSeeds >= 1, '这一轮应该研究了线索');
  const row = getNote(db, note.id);
  assert.equal(row.status, 'merged', '研究出了认知 ⇒ 线索被吸收');
  assert.ok(row.merged_into, '要记下吸收进哪条认知');
  db.close();
});

test('研究没出结论 ⇒ 线索暂缓（deferred），不是丢弃', async () => {
  const db = fixture();
  const note = insertNote(db, {
    machine_id: 'M', project: 'proj-x', question: 'q', content: 'c',
  });
  const completeFn = async () => JSON.stringify({ conclude: { type: 'NOTHING' } });
  const stats = await runResearch(db, cfg, {
    seeds: 1, noteSeeds: 1, completeFn, respectHistory: false,
  });
  assert.ok(stats.noteSeeds >= 1);
  const row = getNote(db, note.id);
  assert.equal(row.status, 'deferred', '没结论 ⇒ 暂缓，不是丢弃');
  db.close();
});
