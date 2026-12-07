/**
 * 证据闸门回归测试（2026-12-07，P1-1 与 P1-2）。
 *
 * P1-1：候选**自己验证自己**。
 *   旧：`String(evidence[0]).replace(/:\d+$/,'')` 把 `sessionId:seq` 去掉
 *   `:seq` 得到 `sessionId`，去查 `episode_id = sessionId`——但 episode_id
 *   实际是 `sessionId#tN`，永远查不到 → after=0 → `started_at > 0` 恒真
 *   → 候选自己的源 episode 被当成"后续独立验证"。
 *
 * P1-2：证据跨度虚高。
 *   旧：`String(r).split(':')[0]` 取 session id，对没有冒号的 `sessionId#tNN`
 *   返回整个字符串（含 #tNN）→ 每个 turn 算一个独立 session →
 *   同一 session 的 5 个 turn 能通过"跨 2 个 session"的 insight 闸门。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '../store/db.mjs';
import {
  findSourceEpisode,
  parseEvidenceRef,
  reevaluateCandidates,
  verifiedByLaterEpisode,
} from '../learner/curate.mjs';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-gate-'));
  const db = openStore(join(dir, 'learning.db'));
  return db;
}

function insertEpisode(db, { episodeId, sessionId, machineId = 'm1', project = 'p1',
  startedAt, endedAt, outcome = 'ok', result = '', evidenceRefs = '[]' }) {
  db.prepare(
    `INSERT INTO episode(episode_id,session_id,machine_id,project,started_at,ended_at,
       objective,attempts,result,outcome,evidence_refs,memory_ids,raw_bytes,signal,observed_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(episodeId, sessionId, machineId, project, startedAt, endedAt, 'obj', '[]',
    result, outcome, evidenceRefs, '[]', 0, null, Date.now());
}

function insertCandidate(db, { id, kind = 'env_fact', scope = 'project', machineId = 'm1',
  project = 'p1', content, evidenceRefs, confidence = 0.7, status = 'candidate' }) {
  db.prepare(
    `INSERT INTO cognition(id,kind,scope,machine_id,project,status,confidence,revision,
       content,evidence_refs,counterexamples,related,supersedes,created_at,updated_at,
       last_recalled_at,recall_count,retired_reason)
     VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,0,?)`,
  ).run(id, kind, scope, machineId, project, status, confidence,
    JSON.stringify(content), JSON.stringify(evidenceRefs), null, null, null,
    Date.now(), Date.now(), null, null);
}

test('parseEvidenceRef 处理两种不兼容格式', () => {
  const hash = parseEvidenceRef('session-abc#t67');
  assert.equal(hash.sessionId, 'session-abc');
  assert.equal(hash.episodeId, 'session-abc#t67');

  const colon = parseEvidenceRef('session-abc:425');
  assert.equal(colon.sessionId, 'session-abc');
  assert.equal(colon.seq, 425);
  assert.equal(colon.episodeId, null);

  assert.equal(parseEvidenceRef('').sessionId, '');
  assert.equal(parseEvidenceRef(null).sessionId, '');
});

test('P1-2：#tNN 的 ref 不再被算成独立 session', () => {
  const refs = ['session-x#t1', 'session-x#t2', 'session-x#t3'];
  const sessions = new Set(refs.map((r) => parseEvidenceRef(r).sessionId));
  assert.equal(sessions.size, 1, '同一 session 的多个 turn 只能算 1 个 session');
  // 旧算法会得到 3
  const old = new Set(refs.map((r) => String(r).split(':')[0]));
  assert.equal(old.size, 3, '旧算法确实算成 3（这正是 bug）');
});

test('P1-1：source episode 能被真正定位到', () => {
  const db = freshDb();
  insertEpisode(db, {
    episodeId: 'session-abc#t1',
    sessionId: 'session-abc',
    startedAt: 1000,
    endedAt: 2000,
    evidenceRefs: JSON.stringify([{ session_id: 'session-abc', seq: 425 }]),
  });

  // `#tN` 形式 → 直接命中
  const byHash = findSourceEpisode(db, ['session-abc#t1']);
  assert.ok(byHash, '应定位到 episode');
  assert.equal(byHash.episode_id, 'session-abc#t1');

  // `session:seq` 形式 → 按 evidence_refs 里的 seq 命中
  const byColon = findSourceEpisode(db, ['session-abc:425']);
  assert.ok(byColon, '应按 seq 定位到 episode');
  assert.equal(byColon.episode_id, 'session-abc#t1');
});

test('P1-1：after 有真实时间下界，候选不自我验证', () => {
  const db = freshDb();
  insertEpisode(db, {
    episodeId: 'session-abc#t1',
    sessionId: 'session-abc',
    startedAt: 1000,
    endedAt: 2000,
    result: 'probe path /root/.ssh/pc_ed25519 verified',
    evidenceRefs: JSON.stringify([{ session_id: 'session-abc', seq: 425 }]),
  });
  // 源 episode 自己（早于 after）
  const source = findSourceEpisode(db, ['session-abc:425']);
  const after = source?.ended_at ?? 0;
  assert.ok(after > 0, 'after 必须有真实时间下界，否则 after=0 等于没有约束');

  // 只有源 episode 提到 probe → 排除源 episode 后 verified 应为 0
  const verified = verifiedByLaterEpisode(db,
    { content: '路径是 /root/.ssh/pc_ed25519' },
    { machine_id: 'm1', project: 'p1', after, excludeEpisode: source.episode_id });
  assert.equal(verified, 0, '源 episode 自己不能算"后续独立验证"');

  // 旧算法（after=0）的真实危害：**没有时间下界**，于是一个**更早**的、
  // 与源无关的 episode 也会被算成"后续验证"——把先后关系倒过来。
  // 造一个比源 episode 更早的 episode：
  insertEpisode(db, {
    episodeId: 'session-early#t1',
    sessionId: 'session-early',
    startedAt: 500,
    endedAt: 600,
    result: 'probe /root/.ssh/pc_ed25519 ok',
  });
  const oldVerified = verifiedByLaterEpisode(db,
    { content: '路径是 /root/.ssh/pc_ed25519' },
    { machine_id: 'm1', project: 'p1', after: 0, excludeEpisode: source.episode_id });
  assert.equal(oldVerified, 1, '旧算法（after=0）会把更早的 episode 也算成验证——这正是 bug');

  const newVerified = verifiedByLaterEpisode(db,
    { content: '路径是 /root/.ssh/pc_ed25519' },
    { machine_id: 'm1', project: 'p1', after, excludeEpisode: source.episode_id });
  assert.equal(newVerified, 0, '新算法有 after 下界，更早的 episode 不算验证');
});

test('P1-1：真正的后续 episode 才算验证', () => {
  const db = freshDb();
  insertEpisode(db, {
    episodeId: 'session-abc#t1',
    sessionId: 'session-abc',
    startedAt: 1000,
    endedAt: 2000,
    result: 'probe /root/.ssh/pc_ed25519 ok',
    evidenceRefs: JSON.stringify([{ session_id: 'session-abc', seq: 425 }]),
  });
  insertEpisode(db, {
    episodeId: 'session-def#t1',
    sessionId: 'session-def',
    startedAt: 5000,
    endedAt: 6000,
    result: 'probe /root/.ssh/pc_ed25519 ok again',
  });
  const source = findSourceEpisode(db, ['session-abc:425']);
  const verified = verifiedByLaterEpisode(db,
    { content: '路径是 /root/.ssh/pc_ed25519' },
    { machine_id: 'm1', project: 'p1',
      after: source.ended_at, excludeEpisode: source.episode_id });
  assert.equal(verified, 1, '真正的后续 episode 应算作验证');
});

test('reevaluateCandidates 不再把自证的候选提升为 active', () => {
  const db = freshDb();
  insertEpisode(db, {
    episodeId: 'session-abc#t1',
    sessionId: 'session-abc',
    startedAt: 1000,
    endedAt: 2000,
    result: 'probe /root/.ssh/pc_ed25519 ok',
    evidenceRefs: JSON.stringify([{ session_id: 'session-abc', seq: 425 }]),
  });
  insertCandidate(db, {
    id: 'cog_selfverify',
    content: '路径是 /root/.ssh/pc_ed25519',
    evidenceRefs: ['session-abc:425'],
  });

  const out = reevaluateCandidates(db);
  assert.equal(out.promoted, 0, '自证的候选不该被提升为 active');
  const row = db.prepare("SELECT status FROM cognition WHERE id='cog_selfverify'").get();
  assert.equal(row.status, 'candidate');
});
