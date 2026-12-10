/**
 * 反思的**归属项目**与**线索关联**（2026-12-10 用户评审第 6 条）。
 *
 * 1. 反思事件里的 project_id 已用于**选实践材料**，但没传给**认知写入**
 *    ⇒ 材料归属与认知归属不一致（为 A 项目回顾的认识落成 machine 级）。
 * 2. 重构研究成功后，先前记的**认知线索**没跟最终认知关联
 *    ⇒ 之后普通 Researcher 会**重复研究同一个问题**。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openStore, insertCognition, listNotes } from '../store/db.mjs';
import { runReflection, runReconstructionResearch } from '../learner/reflect.mjs';

function fixture(project = 'P') {
  const db = openStore(':memory:', { readonly: false });
  insertCognition(db, {
    id: 'cog_x', kind: 'insight', scope: 'machine', machine_id: 'M', project,
    content: '承接集中在特定价位，这是观察到的现象',
    evidence_refs: '[]', confidence: 0.7, status: 'active',
  });
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, evidence_refs, raw_bytes, signal)
     VALUES('ep_1','s1','M',?,?,?,'做 X','[]','失败','failed','["s1:1"]',0,'turn_end:error')`,
  ).run(project, Date.now() - 1000, Date.now());
  return db;
}

const INSIGHT = {
  outcome: 'abstraction', reason: '测试用的理由', direction: '测试用的方向',
  content: '测试用的一条认识', confidence: 0.8, evidence: ['e1'],
};

test('归属项目：反思产出的认知落在焦点项目上（不是全局）', async () => {
  const db = fixture('P');
  db.prepare(
    `INSERT INTO reflection_opportunity(id, agent_scope, project_id, type, summary,
        digest, status, created_at, updated_at, count)
     VALUES('opp1', 'user', 'proj-A', 'project', '回顾 proj-A', 'd1', 'pending', ?, ?, 1)`,
  ).run(Date.now(), Date.now());
  const opportunity = db.prepare('SELECT * FROM reflection_opportunity WHERE id=?').get('opp1');

  const stats = await runReflection(db, { machineId: 'M' }, {
    opportunity, machine_id: 'M',
    completeFn: async () => JSON.stringify(INSIGHT),
  });

  assert.ok(stats.cognition_id, '应该写入了认知');
  const cog = db.prepare('SELECT scope, project, machine_id FROM cognition WHERE id=?')
    .get(stats.cognition_id);
  assert.equal(cog.scope, 'project', '认知应是 project 级（不是 machine 级）');
  assert.equal(cog.project, 'proj-A', '认知应归属焦点项目');
  assert.equal(cog.machine_id, 'M');
  db.close();
});

test('归属项目：没有焦点项目时回落为 machine 级', async () => {
  const db = fixture('P');
  const stats = await runReflection(db, { machineId: 'M' }, {
    machine_id: 'M', completeFn: async () => JSON.stringify(INSIGHT),
  });
  assert.ok(stats.cognition_id, '应该写入了认知');
  const cog = db.prepare('SELECT scope FROM cognition WHERE id=?').get(stats.cognition_id);
  assert.equal(cog.scope, 'machine', '没有焦点项目时应是 machine 级');
  db.close();
});

test('线索关联：重构研究成功后，线索标记 merged 且指向产出的框架', async () => {
  const db = fixture('proj-A');
  db.prepare(
    `INSERT INTO cognition_note(id, machine_id, project, task_ref, question, content,
        related_refs, status, merged_into, created_at, updated_at, seeded_at, deferred_at, count)
     VALUES('note1', 'M', 'proj-A', NULL, '要检验的新问题', '线索内容', '[]',
        'pending', NULL, ?, ?, NULL, NULL, 1)`,
  ).run(Date.now(), Date.now());

  const before = listNotes(db, { statuses: ['pending'], machine_id: 'M', project: 'proj-A' });
  assert.equal(before.length, 1, '前置：有一条 pending 线索');

  const stats = await runReconstructionResearch(db, { machineId: 'M' }, {
    facts: { experiences: [], cognitions: [], troubles: [], leads: [] },
    reflection: {
      outcome: 'reconstruct', reason: '要重新认识的现实问题', direction: '初步方向',
      new_question: '要检验的新问题', how_to_check: '怎么检验', evidence: ['e1'],
    },
    machine_id: 'M', project: 'proj-A', clueId: 'note1',
    // ⚠️ complete() 返回 {text, ...} —— 不是裸字符串（重构模块第 573 行）。
    completeFn: async () => ({ text: JSON.stringify({
      should_reconstruct: true,
      direction: '把承接看成状态转换',
      borrowed_from: '控制论的传递函数',
      new_question: '承接强度对价格的敏感度函数形状是什么',
      how_to_check: '用分钟线数据拟合',
      evidence: ['ep_1'],
    }) }),
  });

  assert.ok(stats.cognition_id, '应该产出框架');
  const note = db.prepare('SELECT status, merged_into FROM cognition_note WHERE id=?').get('note1');
  assert.equal(note.status, 'merged', '线索应标记为 merged');
  assert.equal(note.merged_into, stats.cognition_id, '线索应指向产出的框架');

  const after = listNotes(db, { statuses: ['pending'], machine_id: 'M', project: 'proj-A' });
  assert.equal(after.length, 0, 'merged 的线索不该再被选为研究种子');
  db.close();
});
