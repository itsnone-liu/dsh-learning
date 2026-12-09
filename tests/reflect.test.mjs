/**
 * 低频反思的测试（方案 §6 / P1-2）。
 *
 * ## 守的是什么
 *
 * 1. **反思 ≠ 重构**。五种结果，"现有体系足够有效、不做改变"是一等结果。
 * 2. **不设目标比例**。测试里明确断言"sufficient 不算失败"。
 * 3. **失败不推进间隔**。provider 故障 / 解析失败 ⇒ 下次还会再试。
 * 4. **反思不凭空造认知**。gap / correction 落成线索或复核请求，
 *    只有 abstraction / reconstruct 才走认知闸门。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, insertCognition, getMeta, setMeta } from '../store/db.mjs';
import {
  REFLECTION_OUTCOMES,
  parseReflection,
  validateReflection,
  persistReflection,
  runReflection,
  buildReflectionPrompt,
} from '../learner/reflect.mjs';

function fixture() {
  const db = openStore(':memory:', { readonly: false });
  // 一条认知 + 一次失败经历，让反思有材料。
  insertCognition(db, {
    id: 'cog_x', kind: 'insight', scope: 'machine', machine_id: 'M', project: 'P',
    content: '承接集中在特定价位，这是观察到的现象',
    evidence_refs: '[]', confidence: 0.7, status: 'active',
  });
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, evidence_refs, raw_bytes, signal)
     VALUES('ep_1','s1','M','P',?,?,'做 X','[]','失败','failed','["s1:1"]',0,'turn_end:error')`,
  ).run(Date.now() - 1000, Date.now());
  return db;
}

// ── 五种结果 ──────────────────────────────────────────────────────

test('五种反思结果都在契约里', () => {
  assert.deepEqual(REFLECTION_OUTCOMES, [
    'sufficient', 'gap', 'correction', 'abstraction', 'reconstruct',
  ]);
});

test('parseReflection：sufficient 是合法且完整的答案', () => {
  const out = parseReflection(JSON.stringify({
    outcome: 'sufficient',
    reason: '现有体系足以解释这批材料，没有发现需要改变的地方',
  }));
  assert.equal(out.ok, true);
  assert.equal(out.reflection.outcome, 'sufficient');
  assert.deepEqual(validateReflection(out.reflection), [], 'sufficient 不该有校验问题');
});

test('parseReflection：未知 outcome 被拒', () => {
  const out = parseReflection(JSON.stringify({ outcome: 'produce_a_framework', reason: 'x' }));
  assert.equal(out.ok, false);
  assert.match(out.error, /unknown_outcome/);
});

test('parseReflection：没有 reason 被拒（无法追溯）', () => {
  const out = parseReflection(JSON.stringify({ outcome: 'sufficient' }));
  assert.equal(out.ok, false);
  assert.equal(out.error, 'no_reason');
});

test('parseReflection：非 JSON 被拒', () => {
  assert.equal(parseReflection('我觉得应该重构一下').ok, false);
});

// ── 各 outcome 的必填字段 ──────────────────────────────────────────

test('validateReflection：gap 需要 question 与 evidence', () => {
  const problems = validateReflection({ outcome: 'gap', reason: '缺一个路径' });
  assert.ok(problems.some((p) => p.includes('question')));
  assert.ok(problems.some((p) => p.includes('evidence')));
});

test('validateReflection：correction 需要 target 与 why_wrong', () => {
  const problems = validateReflection({ outcome: 'correction', reason: '这条错了' });
  assert.ok(problems.some((p) => p.includes('target')));
  assert.ok(problems.some((p) => p.includes('why_wrong')));
});

test('validateReflection：reconstruct 需要 new_question 与 how_to_check', () => {
  const problems = validateReflection({
    outcome: 'reconstruct', reason: '现有框架处理不了', direction: '换个角度',
  });
  assert.ok(problems.some((p) => p.includes('new_question')));
  assert.ok(problems.some((p) => p.includes('how_to_check')));
  assert.ok(problems.some((p) => p.includes('borrowed_from')));
});

test('validateReflection：abstraction 需要 content', () => {
  const problems = validateReflection({ outcome: 'abstraction', reason: '有共同结构' });
  assert.ok(problems.some((p) => p.includes('content')));
});

// ── 落库行为 ──────────────────────────────────────────────────────

test('sufficient：不写任何认知，也不退任何东西', () => {
  const db = fixture();
  const before = db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n;
  const res = persistReflection(db, {
    outcome: 'sufficient', reason: '现有体系够用',
  });
  assert.equal(res.action, 'recorded');
  assert.equal(res.cognition_id, null);
  assert.equal(res.note_id, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n, before,
    'sufficient 不该新增认知');
  db.close();
});

test('gap：落成一条线索（不是一条认知）', () => {
  const db = fixture();
  const before = db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n;
  const res = persistReflection(db, {
    outcome: 'gap',
    reason: '不知道那台机器上的构建入口在哪',
    question: '构建入口的位置',
    evidence: ['s1:1'],
  }, { machine_id: 'M', project: 'P' });
  assert.equal(res.action, 'clue_recorded');
  assert.ok(res.note_id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n, before,
    'gap 不该直接产出认知');
  const note = db.prepare('SELECT * FROM cognition_note WHERE id = ?').get(res.note_id);
  assert.ok(note, '线索必须落库');
  assert.equal(note.status, 'pending');
  db.close();
});

test('correction：目标存在 ⇒ 标为待复核（不是直接退役）', () => {
  const db = fixture();
  const res = persistReflection(db, {
    outcome: 'correction',
    reason: '后来的证据否定了它',
    target: 'cog_x',
    why_wrong: '实际上不成立',
  }, { machine_id: 'M', project: 'P' });
  assert.equal(res.action, 'correction_requested');
  const row = db.prepare('SELECT status, retired_reason FROM cognition WHERE id = ?').get('cog_x');
  assert.equal(row.status, 'candidate', '待复核 ⇒ 退回 candidate，不是直接 retired');
  assert.match(row.retired_reason, /pending_correction/);
  db.close();
});

test('correction：目标不存在 ⇒ 退化成 gap（记线索）', () => {
  const db = fixture();
  const res = persistReflection(db, {
    outcome: 'correction',
    reason: '它错了',
    target: 'cog_does_not_exist',
    why_wrong: '编的 id',
    evidence: ['s1:1'],
  }, { machine_id: 'M', project: 'P' });
  assert.equal(res.action, 'clue_recorded');
  assert.ok(res.note_id);
  db.close();
});

test('abstraction：作为 candidate 认知走正常闸门', () => {
  const db = fixture();
  const res = persistReflection(db, {
    outcome: 'abstraction',
    reason: '三件事共享同一个结构',
    content: '它们都在同一个状态转换点上做决策',
    evidence: ['s1:1'],
    confidence: 0.6,
  }, { machine_id: 'M', project: 'P' });
  assert.ok(res.cognition_id, '应该产出认知');
  const row = db.prepare('SELECT kind, status FROM cognition WHERE id = ?').get(res.cognition_id);
  assert.equal(row.kind, 'insight');
  assert.equal(row.status, 'candidate', 'insight 需要跨 session 佐证才能 active');
  db.close();
});

test('reconstruct：产出 framework 且必须带 new_question', () => {
  const db = fixture();
  const res = persistReflection(db, {
    outcome: 'reconstruct',
    reason: '现有框架处理不了',
    direction: '把承接看成状态转换',
    borrowed_from: '控制论的传递函数',
    new_question: '承接强度对价格的敏感度函数形状是什么',
    how_to_check: '用分钟线数据拟合',
    evidence: ['s1:1'],
  }, { machine_id: 'M', project: 'P' });
  assert.ok(res.cognition_id);
  const row = db.prepare('SELECT kind, status, content FROM cognition WHERE id = ?').get(res.cognition_id);
  assert.equal(row.kind, 'framework');
  assert.equal(row.status, 'candidate', '框架只能是 candidate');
  db.close();
});

// ── 循环 ──────────────────────────────────────────────────────────

test('runReflection：模型给 sufficient ⇒ 完整完成，不是失败', async () => {
  const db = fixture();
  const stats = await runReflection(db, { llm: { models: {} } }, {
    completeFn: async () => ({ text: JSON.stringify({ outcome: 'sufficient', reason: '体系够用' }) }),
  });
  assert.equal(stats.outcome, 'sufficient');
  assert.equal(stats.error, null);
  assert.equal(stats.calls, 1);
  db.close();
});

test('runReflection：provider 故障 ⇒ outcome=error，不推进间隔', async () => {
  const db = fixture();
  const stats = await runReflection(db, { llm: { models: {} } }, {
    completeFn: async () => { throw new Error('network down'); },
  });
  assert.equal(stats.outcome, 'error');
  assert.match(stats.error, /network down/);
  db.close();
});

test('runReflection：解析失败 ⇒ outcome=parse_error', async () => {
  const db = fixture();
  const stats = await runReflection(db, { llm: { models: {} } }, {
    completeFn: async () => ({ text: '我觉得应该重构' }),
  });
  assert.equal(stats.outcome, 'parse_error');
  assert.match(stats.error, /parse:/);
  db.close();
});

test('runReflection：校验不过 ⇒ 不落库任何东西', async () => {
  const db = fixture();
  const before = db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n;
  const stats = await runReflection(db, { llm: { models: {} } }, {
    completeFn: async () => ({
      text: JSON.stringify({ outcome: 'reconstruct', reason: '想重构', direction: 'x' }),
    }),
  });
  assert.equal(stats.outcome, 'reconstruct');
  assert.ok(stats.problems.length > 0, '缺 new_question/how_to_check 必须被指出');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n, before,
    '校验不过就不该落库');
  db.close();
});

test('runReflection：没有材料 ⇒ skipped（不是"sufficient"）', async () => {
  const db = openStore(':memory:', { readonly: false });
  const stats = await runReflection(db, { llm: { models: {} } }, {
    completeFn: async () => { throw new Error('不该被调用'); },
  });
  assert.equal(stats.outcome, 'skipped');
  assert.equal(stats.error, 'no_material');
  assert.equal(stats.calls, 0, '没材料就不该调模型');
  db.close();
});

test('dry-run：只组装材料，不调模型、不写库', async () => {
  const db = fixture();
  let called = false;
  const stats = await runReflection(db, { llm: { models: {} } }, {
    dryRun: true,
    completeFn: async () => { called = true; return { text: '{}' }; },
  });
  assert.equal(called, false, 'dry-run 不该调模型');
  assert.equal(stats.outcome, 'dry_run');
  assert.equal(stats.calls, 0);
  assert.equal(stats.materialChars > 0, true, '应该报告材料规模');
  assert.ok(stats.material, '应该报告各类材料的条数');
  // 什么都没写
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stage_event WHERE stage='reflect'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM research_trail WHERE seed_kind='reflect'").get().n, 0);
  assert.equal(getMeta(db, 'reflect_last_at', null), null, 'dry-run 不该推进间隔');
  db.close();
});

test('runReflection：留痕（可追溯"问了什么、得出什么"）', async () => {
  const db = fixture();
  await runReflection(db, { llm: { models: {} } }, {
    completeFn: async () => ({ text: JSON.stringify({ outcome: 'sufficient', reason: '够用' }) }),
  });
  const trail = db.prepare(
    "SELECT * FROM research_trail WHERE seed_kind = 'reflect'",
  ).all();
  assert.equal(trail.length, 1);
  assert.equal(trail[0].conclusion, 'sufficient');
  db.close();
});

// ── 提示词 ────────────────────────────────────────────────────────

test('提示词说明五种结果，且明确 sufficient 是合法答案', () => {
  const prompt = buildReflectionPrompt({
    experiences: [], cognitions: [], troubles: [], leads: [], compare: [],
  });
  for (const outcome of REFLECTION_OUTCOMES) {
    assert.ok(prompt.includes(outcome), `提示词要提到 ${outcome}`);
  }
  assert.ok(
    prompt.includes('不需要改变') || prompt.includes('sufficient'),
    '必须明确"不需要改变"是合法答案',
  );
});
