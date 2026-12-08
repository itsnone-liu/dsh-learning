/**
 * 认知结构层测试（2026-12-07 第 0/1 步）。
 *
 * 覆盖：
 * - origin 维度（归纳/类比/外部）与 kind 正交
 * - framework 与 methodology 并列、门槛不同
 * - 认知关系（一等节点、双时态、张力未消解）
 * - 扎根度用**独立佐证**而不是轮数
 * - 引用解析：两种格式 + 畸形格式都能落到 episode
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openStore, addRelation, relationsOf, tensionClusters, entrenchment }
  from '../store/db.mjs';
import { resolveEpisode, episodeIdsOf } from '../learner/refs.mjs';
import { initialStatus } from '../learner/curate.mjs';

function freshDb() {
  const path = `/tmp/dsl-struct-${process.pid}-${Math.random().toString(36).slice(2)}.db`;
  return openStore(path, { readonly: false });
}

function addEpisode(db, id, sessionId, { outcome = 'ok', seqs = [] } = {}) {
  db.prepare(
    `INSERT INTO episode(episode_id,session_id,machine_id,project,started_at,ended_at,
       objective,attempts,result,outcome,evidence_refs,memory_ids,raw_bytes,signal,observed_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, sessionId, 'm1', 'p1', 1000, 2000, 'obj',
    JSON.stringify(seqs.map((s) => ({ seq: s, name: 'bash' }))),
    'res', outcome, JSON.stringify(seqs.map((s) => ({ session_id: sessionId, seq: s }))),
    null, 100, null, null);
}

test('origin 是独立于 kind 的维度', () => {
  const db = freshDb();
  const before = db.prepare('SELECT COUNT(*) AS n FROM pragma_table_info(?) WHERE name=?')
    .all('cognition', 'origin')[0]?.n ?? 0;
  assert.equal(before, 1, 'cognition 表必须有 origin 列');
  db.close();
});

test('framework 与 methodology 并列，门槛不同', () => {
  // methodology：靠跨经历佐证成立
  const methodology = initialStatus(
    { kind: 'methodology', scope: 'project', confidence: 0.8, evidence: ['a', 'b'] },
    { distinctSessions: 3, distinctProjects: 2 },
  );
  assert.equal(methodology.status, 'active', 'methodology 有 3 个 session 就该 active');

  // framework：同样的佐证数**不够**——它要的是可检验的新问题
  const frameworkWithout = initialStatus(
    { kind: 'framework', scope: 'project', confidence: 0.8, evidence: ['a', 'b'] },
    { distinctSessions: 3, distinctProjects: 2 },
  );
  assert.equal(frameworkWithout.status, 'candidate');
  assert.match(frameworkWithout.reason, /new_question/);

  // 有 new_question 才往前走（但仍不进 active——需要外部验证）
  const frameworkWith = initialStatus(
    {
      kind: 'framework', scope: 'project', confidence: 0.8, evidence: ['a'],
      new_question: '如果把每次转换看作投影，哪一层的关系应当跨层保持？',
    },
    { distinctSessions: 1, distinctProjects: 0 },
  );
  assert.equal(frameworkWith.status, 'candidate');
  assert.match(frameworkWith.reason, /pending_validation/);
});

test('关系是一等节点，可带元数据与时态', () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO cognition(id,kind,scope,machine_id,project,content,evidence_refs,status,
       revision,confidence,created_at,updated_at,origin)
     VALUES('nd_a','insight','project','m1','p1','A','[]','active',1,0.7,1,1,'induction')`,
  ).run();
  db.prepare(
    `INSERT INTO cognition(id,kind,scope,machine_id,project,content,evidence_refs,status,
       revision,confidence,created_at,updated_at,origin)
     VALUES('nd_b','insight','project','m1','p1','B','[]','active',1,0.7,1,1,'induction')`,
  ).run();

  addRelation(db, {
    src_id: 'nd_a', dst_id: 'nd_b', relation: 'tensions',
    basis: '两者对同一现象给出相反解释', note: '由抽象过程发现',
  });
  const rels = relationsOf(db, 'nd_a');
  assert.equal(rels.length, 1);
  assert.equal(rels[0].relation, 'tensions');
  assert.equal(rels[0].basis, '两者对同一现象给出相反解释');
  assert.equal(rels[0].resolved_at, null, '新关系应是未消解的');

  // 幂等：同一对再��立不产生第二条
  addRelation(db, { src_id: 'nd_a', dst_id: 'nd_b', relation: 'tensions' });
  assert.equal(relationsOf(db, 'nd_a').length, 1);
  db.close();
});

test('张力聚集是重构候选信号', () => {
  const db = freshDb();
  const ins = (id) => db.prepare(
    `INSERT INTO cognition(id,kind,scope,machine_id,project,content,evidence_refs,status,
       revision,confidence,created_at,updated_at,origin)
     VALUES(?,'insight','project','m1','p1','x','[]','active',1,0.7,1,1,'induction')`,
  ).run(id);
  ins('nd_1'); ins('nd_2'); ins('nd_3'); ins('nd_other');
  addRelation(db, { src_id: 'nd_1', dst_id: 'nd_2', relation: 'tensions' });
  addRelation(db, { src_id: 'nd_1', dst_id: 'nd_3', relation: 'tensions' });
  addRelation(db, { src_id: 'nd_other', dst_id: 'nd_2', relation: 'tensions' });

  const clusters = tensionClusters(db, { minCount: 2 });
  assert.ok(clusters.length >= 1, '应有聚集的张力源');
  // 查询返回的列名是 cognition_id（AS 别名），不是 src_id
  assert.equal(clusters[0].cognition_id, 'nd_1', 'nd_1 有两条未消解张力');
  assert.equal(clusters[0].tension_count, 2);
  db.close();
});

test('扎根度用独立佐证数，不���轮数', () => {
  const db = freshDb();
  addEpisode(db, 's1#t1', 's1', { seqs: [1] });
  addEpisode(db, 's1#t2', 's1', { seqs: [2] });
  addEpisode(db, 's2#t1', 's2', { seqs: [1] });
  db.prepare(
    `INSERT INTO cognition(id,kind,scope,machine_id,project,content,evidence_refs,status,
       revision,confidence,created_at,updated_at,origin)
     VALUES('nd_x','insight','project','m1','p1','x',?,'active',1,0.9,?,?,'induction')`,
  ).run(JSON.stringify(['s1#t1', 's1#t2', 's2#t1']), Date.now(), Date.now());

  const e = entrenchment(db, 'nd_x');
  // 3 条引用但只在 2 个 session → 独立佐证数是 2，不是 3
  assert.equal(e.parts.corroborations, 2, '同一 session 的多个 turn 不算独立佐证');
  assert.equal(e.parts.reliability, 1, '三条证据全是 ok → 可靠性 1');
  assert.ok(e.weight > 0.5, `扎根度应不低，实际 ${e.weight}`);
  db.close();
});

test('引用解析：两种格式与畸形格式都能落到 episode', () => {
  const db = freshDb();
  addEpisode(db, 'sessA#t1', 'sessA', { seqs: [10, 11, 12] });
  addEpisode(db, 'sessB#t7', 'sessB', { seqs: [99] });

  // #tN 格式：直接命中
  assert.equal(resolveEpisode(db, 'sessB#t7').episodeId, 'sessB#t7');
  // :seq 格式：走区间定位
  const r = resolveEpisode(db, 'sessA:11');
  assert.equal(r.episodeId, 'sessA#t1', 'seq 11 落在 sessA#t1 的区间里');
  // 畸形格式 :tNN —— 库里实测有 4 条
  const m = resolveEpisode(db, 'sessB:t7');
  assert.equal(m.episodeId, 'sessB#t7', '畸形格式按 turn 解析');
  // 不存在的 session 不猜
  assert.equal(resolveEpisode(db, 'nope#t1').episodeId, null);
  db.close();
});

test('episodeIdsOf 去重且只保留解析成功的', () => {
  const db = freshDb();
  addEpisode(db, 'sessA#t1', 'sessA', { seqs: [10] });
  const ids = episodeIdsOf(db, ['sessA#t1', 'sessA:10', 'ghost#t1']);
  assert.deepEqual(ids, ['sessA#t1'], '同一 episode 只出现一次，未解析的丢弃');
  db.close();
});
