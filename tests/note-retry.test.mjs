/**
 * 暂缓原因区分与按需重新激活（用户 2026-12-10 评审 P1 第 3 条）。
 *
 * ## 问题
 *
 * 原来"研究没出结论 ⇒ deferred"，但"没出结论"其实是三件事：
 *
 *   - provider 故障   —— 根本没查成
 *   - 预算耗尽       —— 没查成
 *   - 真的没答案     —— 查完了，没有
 *
 * 混在一起 ⇒ provider 故障导致的暂缓看起来像"这条线索没价值"，
 * 于是永远不会被重试 —— 但它本来只是**没查成**。
 *
 * ## 重新激活的方式
 *
 * **不按时间强制复活**（用户明确要求）。只有两种理由才值得再试：
 *   ① 暂缓原因是"没查成"
 *   ② 暂缓之后**出现了新的相关经历**
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, insertNote, getNote, updateNoteStatus, listRetryableNotes } from '../store/db.mjs';
import { deferReasonOf, selectSeeds, runResearch } from '../learner/research.mjs';

function fixture() {
  const db = openStore(':memory:', { readonly: false });
  return db;
}

function addEpisode(db, id, session, startedAt, outcome = 'ok') {
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, evidence_refs, raw_bytes, signal)
     VALUES(?,?,?,?,?,?,'做 X','[]','结果',?,'[]',0,NULL)`,
  ).run(id, session, 'M', 'P', startedAt, startedAt, outcome);
}

// ── 暂缓原因 ──────────────────────────────────────────────────────

test('deferReasonOf：区分三种结局', () => {
  assert.equal(deferReasonOf({ conclusion: 'budget_exhausted' }), 'budget_exhausted');
  assert.equal(deferReasonOf({ conclusion: 'provider_blocked' }), 'provider_failed');
  assert.equal(deferReasonOf({ conclusion: 'error' }), 'provider_failed');
  assert.equal(deferReasonOf({ conclusion: 'parse_error' }), 'provider_failed');
  assert.equal(deferReasonOf({ conclusion: 'no_conclusion_when_forced' }), 'provider_failed');
  assert.equal(deferReasonOf({ conclusion: 'NOTHING' }), 'no_conclusion');
});

test('deferReasonOf：有 error 字段 ⇒ 视为失败', () => {
  assert.equal(deferReasonOf({ conclusion: 'NOTHING', error: 'boom' }), 'provider_failed');
});

test('deferReasonOf：默认落在 no_conclusion（保守）', () => {
  assert.equal(deferReasonOf({}), 'no_conclusion');
  assert.equal(deferReasonOf(null), 'no_conclusion');
});

test('updateNoteStatus：暂缓原因被记下来', () => {
  const db = fixture();
  const note = insertNote(db, { machine_id: 'M', project: 'P', question: 'q', content: 'c' });
  updateNoteStatus(db, note.id, 'deferred', { defer_reason: 'provider_failed' });
  assert.equal(getNote(db, note.id).defer_reason, 'provider_failed');
  db.close();
});

// ── 值得再试的判定 ────────────────────────────────────────────────

test('listRetryableNotes：没查成的 ⇒ 值得再试', () => {
  const db = fixture();
  const a = insertNote(db, { machine_id: 'M', project: 'P', question: 'q1', content: 'c1' });
  const b = insertNote(db, { machine_id: 'M', project: 'P', question: 'q2', content: 'c2' });
  updateNoteStatus(db, a.id, 'deferred', { defer_reason: 'provider_failed' });
  updateNoteStatus(db, b.id, 'deferred', { defer_reason: 'budget_exhausted' });
  const rows = listRetryableNotes(db, {});
  assert.equal(rows.length, 2, '两种"没查成"都该可重试');
  assert.ok(rows.every((r) => r.retry_reason.startsWith('deferred_reason:')));
  db.close();
});

test('listRetryableNotes：真的没答案且没有新材料 ⇒ 不可重试', () => {
  const db = fixture();
  const note = insertNote(db, {
    machine_id: 'M', project: 'P', question: 'q', content: 'c', related_refs: ['s1:1'],
  });
  updateNoteStatus(db, note.id, 'deferred', { defer_reason: 'no_conclusion' });
  const rows = listRetryableNotes(db, {});
  assert.equal(rows.length, 0, '没有新材料就不该重试（否则每晚空转）');
  db.close();
});

test('listRetryableNotes：暂缓之后出现新经历 ⇒ 值得再试', () => {
  const db = fixture();
  const now = Date.now();
  addEpisode(db, 'ep_old#t1', 's1', now - 200_000);
  const note = insertNote(db, {
    machine_id: 'M', project: 'P', question: 'q', content: 'c', related_refs: ['s1:1'],
  });
  updateNoteStatus(db, note.id, 'deferred', { defer_reason: 'no_conclusion' });
  assert.equal(listRetryableNotes(db, {}).length, 0, '还没有新材料');

  // 暂缓之后，同一个 session 有了新经历
  addEpisode(db, 'ep_new#t2', 's1', now + 1000);
  const rows = listRetryableNotes(db, {});
  assert.equal(rows.length, 1, '有新材料了 ⇒ 值得再试');
  assert.equal(rows[0].retry_reason, 'new_material');
  assert.equal(rows[0].new_material, 1);
  db.close();
});

test('listRetryableNotes：新的经历在别的 session ⇒ 不算新材料', () => {
  const db = fixture();
  const now = Date.now();
  addEpisode(db, 'ep_old#t1', 's1', now - 200_000);
  const note = insertNote(db, {
    machine_id: 'M', project: 'P', question: 'q', content: 'c', related_refs: ['s1:1'],
  });
  updateNoteStatus(db, note.id, 'deferred', { defer_reason: 'no_conclusion' });
  addEpisode(db, 'ep_other#t1', 's2', now + 1000);
  assert.equal(listRetryableNotes(db, {}).length, 0, '别的 session 的经历不算');
  db.close();
});

// ── 选种 ──────────────────────────────────────────────────────────

test('selectSeeds：暂缓且没查成的线索会被重新选中', () => {
  const db = fixture();
  const note = insertNote(db, { machine_id: 'M', project: 'P', question: 'q', content: 'c' });
  updateNoteStatus(db, note.id, 'deferred', { defer_reason: 'provider_failed' });
  const seeds = selectSeeds(db, { n: 4, noteSeeds: 2, respectHistory: false });
  const retry = seeds.find((s) => s.kind === 'note');
  assert.ok(retry, "provider 故障导致的暂缓应该被重试");
  assert.equal(retry.retry, true);
  db.close();
});

test('selectSeeds：暂缓且真没答案的，不会被选中', () => {
  const db = fixture();
  const note = insertNote(db, {
    machine_id: 'M', project: 'P', question: 'q', content: 'c', related_refs: ['s1:1'],
  });
  updateNoteStatus(db, note.id, 'deferred', { defer_reason: 'no_conclusion' });
  const seeds = selectSeeds(db, { n: 4, noteSeeds: 2, respectHistory: false });
  assert.equal(seeds.filter((s) => s.kind === 'note').length, 0);
  db.close();
});

// ── 循环里的状态推进 ──────────────────────────────────────────────

const cfg = {
  llm: { maxPromptChars: 14_000, models: { research: 'strong-model' }, model: 'flash' },
  researchRounds: 0, researchCallsPerSeed: 2, researchEvidenceChars: 1000,
  researchSeedsPerRun: 1, researchOpenSampleRatio: 40, researchForeignSeeds: 0,
  researchNoteSeeds: 1,
};

test('runResearch：provider 故障 ⇒ 暂缓原因记为 provider_failed', async () => {
  const db = fixture();
  const note = insertNote(db, {
    machine_id: 'M', project: 'P', question: 'q', content: 'c', related_refs: ['s1:1'],
  });
  addEpisode(db, 'ep_1#t1', 's1', Date.now() - 1000);
  await runResearch(db, cfg, {
    seeds: 1, noteSeeds: 1, respectHistory: false,
    completeFn: async () => { throw new Error('network down'); },
  });
  const row = getNote(db, note.id);
  assert.equal(row.status, 'deferred');
  assert.equal(row.defer_reason, 'provider_failed', '失败导致的暂缓必须能被区分');
  db.close();
});

test('runResearch：真的没答案 ⇒ 暂缓原因记为 no_conclusion', async () => {
  const db = fixture();
  const note = insertNote(db, {
    machine_id: 'M', project: 'P', question: 'q', content: 'c', related_refs: ['s1:1'],
  });
  addEpisode(db, 'ep_1#t1', 's1', Date.now() - 1000);
  await runResearch(db, cfg, {
    seeds: 1, noteSeeds: 1, respectHistory: false,
    completeFn: async () => ({ text: JSON.stringify({ conclude: { type: 'NOTHING' } }) }),
  });
  const row = getNote(db, note.id);
  assert.equal(row.status, 'deferred');
  assert.equal(row.defer_reason, 'no_conclusion');
  db.close();
});
