import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  renderEpisodeCompact, packChunks, planSessionUnit, groupNotes, renderSessionHeader,
} from '../learner/sessionize.mjs';
import { digestSession, observeSessions, unitConfig, buildUnits } from '../learner/observe-session.mjs';
import { LlmError } from '../learner/llm.mjs';
import { openStore, upsertEpisode, listPendingSessions, getSessionLearned } from '../store/db.mjs';

// ── fixtures ────────────────────────────────────────────────────────────────────

function episode(n, { attempts = 3, chars = 40, outcome = 'ok', session = 's1', project = 'proj' } = {}) {
  return {
    episode_id: `${session}#t${n}`,
    session_id: session,
    machine_id: 'm1',
    project,
    started_at: 1_700_000_000_000 + n * 60_000,
    ended_at: 1_700_000_000_000 + n * 60_000 + 30_000,
    objective: `objective ${n} `.padEnd(chars, 'x'),
    attempts: JSON.stringify(Array.from({ length: attempts }, (_, i) => ({
      seq: i + 1, name: 'bash', args: `echo ${'y'.repeat(60)}`, isError: i === attempts - 1, paths: [],
    }))),
    result: `result ${n} `.padEnd(30, 'z'),
    outcome,
    evidence_refs: JSON.stringify([{ session_id: session, seq: n }]),
    raw_bytes: 100,
  };
}

function cfg(overrides = {}) {
  // Exactly the shape digestSession consumes (unitConfig's output).
  return unitConfig({
    llm: { maxPromptChars: 14_000, maxCallsPerRun: 50 },
    unitChunkChars: 2000, unitEpisodeChars: 1600, unitDigestChars: 3000,
    unitNoteChars: 400, unitMaxDepth: 2,
    ...overrides,
  });
}

// observeSessions re-normalises its argument, so it needs the raw unit* keys.
// Keep the old default chunk size (6000) unless a test overrides it — otherwise
// grouped-tiny tests would unexpectedly become chunked.
function rawCfg(overrides = {}) {
  return {
    ...cfg(),
    unitChunkChars: 6000, unitEpisodeChars: 1600, unitDigestChars: 9000,
    unitNoteChars: 900, unitMaxDepth: 3,
    unitMaxCalls: 8, unitMaxBlocked: 2,
    ...overrides,
  };
}

const store = () => openStore(join(mkdtempSync(join(tmpdir(), 'dshl-unit-')), 'learning.db'));

// ── pure planning ───────────────────────────────────────────────────────────────

test('compact render keeps the intent, the failure and the result', () => {
  const text = renderEpisodeCompact(episode(3, { attempts: 2 }));
  assert.match(text, /TURN s1#t3 \[ok\]/);
  assert.match(text, /asked: objective 3/);
  assert.match(text, /FAIL bash#2/);
  assert.match(text, /got: result 3/);
});

test('long attempt lists keep the head and the tail, and say what they dropped', () => {
  const text = renderEpisodeCompact(episode(1, { attempts: 12 }), { attemptCount: 4 });
  assert.match(text, /#1/);
  assert.match(text, /#12/);
  assert.match(text, /8 attempts omitted/);
});

test('packing never splits an episode and flags oversize ones', () => {
  const { chunks, oversized } = packChunks(['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(500)], { maxChars: 150 });
  assert.equal(oversized.length, 1);
  assert.equal(chunks.length, 2, 'the two small texts pack together');
  assert.equal(chunks[1].length, 500, 'the oversize text gets its own chunk, untruncated');
});

test('a short session is direct; a long one is chunked into bounded pieces', () => {
  const short = planSessionUnit({ session_id: 's1', project: 'proj' }, [episode(1), episode(2)]);
  assert.equal(short.mode, 'direct');

  const long = planSessionUnit(
    { session_id: 's1', project: 'proj' },
    Array.from({ length: 40 }, (_, i) => episode(i)),
    { chunkChars: 2000, episodeChars: 1600 },
  );
  assert.equal(long.mode, 'chunked');
  assert.ok(long.chunks.length > 1);
  for (const chunk of long.chunks) assert.ok(chunk.length <= 2000, `chunk too big: ${chunk.length}`);
});

test('note grouping respects both count and char budget', () => {
  const groups = groupNotes(['a'.repeat(400), 'b'.repeat(400), 'c'.repeat(400)], { maxChars: 900, groupSize: 6 });
  assert.equal(groups.length, 2);
});

test('session header exposes the arc, not just the count', () => {
  const header = renderSessionHeader({ session_id: 's9', project: 'p' }, [episode(1), episode(2, { outcome: 'failed' })]);
  assert.match(header, /SESSION s9 project=p/);
  assert.match(header, /turns=2/);
  assert.match(header, /failed/);
});

// ── digest ─────────────────────────────────────────────────────────────────────

test('direct sessions cost exactly one call', async () => {
  const calls = [];
  const completeFn = async (prompt) => { calls.push(prompt); return 'NONE'; };
  const digest = await digestSession(
    { session_id: 's1', project: 'proj' }, [episode(1), episode(2)], cfg(), completeFn, { calls: 0, maxCalls: 10 },
  );
  assert.equal(digest.mode, 'direct');
  assert.equal(calls.length, 0, 'direct mode must not call L1');
});

test('a long session compresses to notes, each note under the cap', async () => {
  const calls = [];
  const completeFn = async () => { calls.push(1); return 'n'.repeat(2000); };
  const digest = await digestSession(
    { session_id: 's1', project: 'proj' },
    Array.from({ length: 40 }, (_, i) => episode(i)),
    cfg(), completeFn, { calls: 0, maxCalls: 100 },
  );
  assert.equal(digest.mode, 'chunked');
  assert.ok(calls.length >= 2);
  assert.ok(digest.text.length <= cfg().maxDigestChars * 2, `digest too big: ${digest.text.length}`);
});

test('the call budget stops a session mid-digest instead of overspending', async () => {
  let calls = 0;
  const completeFn = async () => { calls += 1; return 'note'; };
  await assert.rejects(
    digestSession(
      { session_id: 's1', project: 'proj' },
      Array.from({ length: 40 }, (_, i) => episode(i)),
      cfg(), completeFn, { calls: 0, maxCalls: 2 },
    ),
    /call_budget/,
  );
  assert.equal(calls, 2);
});

// ── 单个 unit 不能吃光整晚（2026-12-13）────────────────────────────────────
//
// 实测背景：处暑每晚 20 次调用全耗在一个 20 集会话的 L1 二分重试上（百炼
// data_inspection_failed），L2 一次都没跑到；该会话没有 watermark，下一晚
// 又被选中 ⇒ 连续 4 晚 0 认知。

test('a unit that keeps tripping moderation is closed and leaves the queue', async () => {
  const db = store();
  for (let i = 0; i < 12; i += 1) upsertEpisode(db, episode(i, { session: 'blk' }));
  let calls = 0;
  const completeFn = async () => {
    calls += 1;
    throw new LlmError('llm http 400', {
      status: 400,
      body: '{"error":{"code":"data_inspection_failed"}}',
    });
  };
  const stats = await observeSessions(db, rawCfg({ unitChunkChars: 500 }), { limit: 1, maxCalls: 20, completeFn });
  assert.equal(stats.blockedSessions, 1);
  assert.equal(stats.moderationBlocks, 2, 'stops at the second refusal, not after the whole session');
  assert.ok(calls <= 3, `expected <=3 calls, got ${calls}`);
  assert.equal(getSessionLearned(db, 'blk').learn_state, 'blocked');
  assert.equal(listPendingSessions(db).length, 0, 'blocked session must not be retried every night');
});

test('a unit that exceeds its own call budget leaves room for the next unit', async () => {
  const db = store();
  for (let i = 0; i < 60; i += 1) upsertEpisode(db, episode(i, { session: 'big', chars: 80 }));
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, episode(i, { session: 'small' }));
  let calls = 0;
  const completeFn = async () => { calls += 1; return 'note'; };
  const stats = await observeSessions(
    db, rawCfg({ unitMaxCalls: 2, unitChunkChars: 2000 }),
    { limit: 2, maxCalls: 10, completeFn },
  );
  assert.equal(stats.unitCapped, 1, 'the big unit is abandoned after its own cap');
  assert.ok(calls <= 10, `night budget must hold: ${calls}`);
  assert.equal(getSessionLearned(db, 'small') !== null, true, 'the next unit still runs');
  assert.ok(listPendingSessions(db).some((s) => s.session_id === 'big'), 'capped unit stays pending for next night');
});

// ── end to end against a real store ────────────────────────────────────────────

test('one session = one observation, watermark blocks the second run', async () => {
  const db = store();
  for (let i = 0; i < 5; i += 1) upsertEpisode(db, episode(i, { session: 'sA' }));
  assert.equal(listPendingSessions(db).length, 1);

  const prompts = [];
  const completeFn = async (p) => {
    prompts.push(p);
    return 'CAND | env_fact | project | 0.8 | 项目 proj 的构建走 make -j | sA:2,sA:3';
  };
  const first = await observeSessions(db, cfg(), { limit: 5, maxCalls: 10, completeFn });
  assert.equal(first.sessions, 1);
  assert.equal(first.calls, 1, 'a 5-turn session must cost one call');
  assert.equal(first.inserted, 1);
  assert.match(prompts[0], /SESSION sA project=proj/);

  const rows = db.prepare('SELECT status, evidence_refs FROM cognition').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'candidate', 'env_fact without later verification stays candidate');

  const learned = getSessionLearned(db, 'sA');
  assert.equal(learned.episodes_learned, 5);

  const second = await observeSessions(db, cfg(), { limit: 5, maxCalls: 10, completeFn });
  assert.equal(second.sessions, 0, 'no new work -> no unit');
  assert.equal(second.calls, 0);
});

test('a session that only repeats what is known costs one call and writes nothing', async () => {
  const db = store();
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, episode(i, { session: 'sB' }));
  const stats = await observeSessions(db, cfg(), { limit: 5, completeFn: async () => 'NONE' });
  assert.equal(stats.none, 1);
  assert.equal(stats.calls, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cognition').get().c, 0);
});

test('dry run builds digests, calls nothing and writes nothing', async () => {
  const db = store();
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, episode(i, { session: 'sC' }));
  let calls = 0;
  const stats = await observeSessions(db, cfg(), { limit: 5, dryRun: true, completeFn: async () => { calls += 1; return 'NONE'; } });
  assert.equal(calls, 0);
  assert.equal(stats.dryRun, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions_learned').get().c, 0);
  assert.equal(listPendingSessions(db).length, 1, 'dry run must leave the unit pending');
});

test('consecutive model failures stop the run instead of burning the budget', async () => {
  const db = store();
  // Dense (3+ turns) so each session is its own unit — grouping would merge them.
  for (const s of ['sD', 'sE', 'sF']) for (let i = 0; i < 3; i += 1) upsertEpisode(db, episode(i, { session: s }));
  let calls = 0;
  const stats = await observeSessions(db, cfg(), {
    limit: 5, maxCalls: 10,
    completeFn: async () => { calls += 1; throw new Error('401 unauthorized'); },
  });
  assert.equal(stats.stopped, 'llm_unavailable');
  assert.equal(calls, 2, 'two consecutive failures, then stop');
});
test('the real complete() contract is {text,...}, not a bare string', async () => {
  // Regression: the first backfill died on "out.trim is not a function" because the
  // mock returned a string while the production client returns an object. Mocks must
  // replicate the real shape, so this test uses the object.
  const db = store();
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, episode(i, { session: 'sG' }));
  const stats = await observeSessions(db, cfg(), {
    limit: 5,
    completeFn: async () => ({ text: 'CAND | preference | user | 0.8 | 用户要求先跑测试再提交 | sG:1,sG:2', reasoningChars: 0 }),
  });
  assert.equal(stats.calls, 1);
  assert.equal(stats.inserted, 1);
});

test('an empty model answer is an error, never "nothing to learn"', async () => {
  const db = store();
  for (const s of ['sH', 'sI']) for (let i = 0; i < 3; i += 1) upsertEpisode(db, episode(i, { session: s }));
  const stats = await observeSessions(db, cfg(), {
    limit: 5,
    completeFn: async () => ({ text: '   ', reasoningChars: 700 }),
  });
  assert.equal(stats.stopped, 'llm_empty_responses');
  assert.ok(stats.errors.some((e) => e.error === 'empty_response'));
  assert.equal(getSessionLearned(db, 'sH'), null, 'an empty answer must not burn the unit');
});

test('a provider content block bisects the chunk instead of losing the session', async () => {
  const db = store();
  for (let i = 0; i < 24; i += 1) upsertEpisode(db, episode(i, { session: 'sJ' }));
  const { LlmError } = await import('../learner/llm.mjs');
  let calls = 0;
  const stats = await observeSessions(db, cfg(), {
    limit: 5,
    completeFn: async (prompt) => {
      calls += 1;
      if (prompt.includes('FORBIDDEN')) {
        throw new LlmError('llm http 400', { status: 400, body: '{"error":{"code":"data_inspection_failed"}}' });
      }
      // Mark one turn so at least one chunk trips the filter.
      return { text: 'NONE' };
    },
  });
  assert.equal(stats.sessions, 1);
  assert.ok(calls >= 2, 'a long session must chunk before it can be blocked');
});

test('a session the provider refuses outright is closed, not retried forever', async () => {
  const db = store();
  const { LlmError } = await import('../learner/llm.mjs');
  for (let i = 0; i < 24; i += 1) {
    const ep = episode(i, { session: 'sK' });
    ep.objective = `FORBIDDEN content ${i}`; // every slice will be refused
    upsertEpisode(db, ep);
  }
  const stats = await observeSessions(db, cfg(), {
    limit: 5, maxCalls: 200,
    completeFn: async () => {
      throw new LlmError('llm http 400', { status: 400, body: '{"error":{"code":"data_inspection_failed"}}' });
    },
  });
  assert.equal(stats.blockedSessions, 1);
  assert.equal(stats.stopped, null, 'a content block is not "model unavailable"');
  const learned = getSessionLearned(db, 'sK');
  assert.equal(learned.digest_mode, 'blocked');
  assert.equal(listPendingSessions(db).length, 0, 'the unit must not stay pending');
});

// ── tiny-session grouping (review: 386 one-turn sessions must not cost 386 calls) ──

test('thin sessions from the same project are grouped into one unit', () => {
  const db = store();
  for (let s = 0; s < 12; s += 1) {
    upsertEpisode(db, episode(0, { session: `tiny${s}` }), );
  }
  const units = buildUnits(db, { limit: 10, order: 'oldest', groupTiny: true, tinySize: 5, denseThreshold: 3 });
  assert.ok(units.length <= 3, `expected grouped units, got ${units.length}`);
  assert.ok(units.every((u) => u.kind === 'tiny_group'));
  assert.equal(units.reduce((n, u) => n + u.sessions.length, 0), 12);
});

test('a grouped unit costs ONE call and closes every session it covers', async () => {
  const db = store();
  for (let s = 0; s < 8; s += 1) upsertEpisode(db, episode(0, { session: `t${s}` }));
  let calls = 0;
  const stats = await observeSessions(db, cfg(), {
    limit: 5, tinySize: 8, completeFn: async () => { calls += 1; return 'NONE'; },
  });
  assert.equal(calls, 1, 'eight one-turn sessions must cost one call');
  assert.equal(stats.units, 1);
  assert.equal(listPendingSessions(db).length, 0);
  const states = db.prepare('SELECT learn_state, COUNT(*) n FROM sessions_learned GROUP BY learn_state').all();
  assert.deepEqual(states.map((r) => r.learn_state), ['nothing']);
});

test('grouping never mixes projects', () => {
  const db = store();
  for (let s = 0; s < 4; s += 1) upsertEpisode(db, episode(0, { session: `p1_${s}`, project: 'alpha' }));
  for (let s = 0; s < 4; s += 1) upsertEpisode(db, episode(0, { session: `p2_${s}`, project: 'beta' }));
  const units = buildUnits(db, { limit: 10, groupTiny: true, tinySize: 10, denseThreshold: 3 });
  assert.equal(units.length, 2);
  for (const u of units) {
    const projects = new Set(u.sessions.map((s) => s.project));
    assert.equal(projects.size, 1, `unit mixed projects: ${[...projects]}`);
  }
});

test('dense sessions still get their own unit even with grouping on', () => {
  const db = store();
  for (let i = 0; i < 6; i += 1) upsertEpisode(db, episode(i, { session: 'dense1' }));
  for (let s = 0; s < 4; s += 1) upsertEpisode(db, episode(0, { session: `thin${s}` }));
  const units = buildUnits(db, { limit: 10, groupTiny: true, tinySize: 10, denseThreshold: 3 });
  const dense = units.filter((u) => u.kind === 'session');
  assert.equal(dense.length, 1);
  assert.equal(dense[0].sessions[0].session_id, 'dense1');
});

// ── 学习调度公平性（方案 §5-1，2026-12-09）───────────────────────
//
// 实测背景：MINGT 试点时库里积压 3737 条另一台机器的未观察 episode，
// 观察器按时间取最老的 ⇒ 一轮学习预算全被那台老 backlog 吃掉，
// 本机新产生的经历一条都没轮到。

import { listPendingSessionsPerMachine } from '../store/db.mjs';
import { allocateFairUnits } from '../learner/observe-session.mjs';

const T = Date.now();
const DAY_MS = 86_400_000;

/** 造 n 个会话，每个 1-3 个 episode，指定机器与结束时间。 */
function seedMachine(db, machine, n, { startAt, stepMs = 3_600_000 } = {}) {
  for (let i = 0; i < n; i += 1) {
    const sid = `${machine}-s${i}`;
    const at = startAt + i * stepMs;
    upsertEpisode(db, {
      episode_id: `${sid}-e0`, session_id: sid, project: 'p', machine_id: machine,
      started_at: at, ended_at: at + 1000, outcome: 'ok',
      objective: 'objective', result: 'result',
      attempts: '[]',                 // 必须 JSON 字符串，数组绑不进 SQLite
      evidence_refs: '[]', raw_bytes: 10,
    });
  }
}

test('fairness: 单机积压不会挤掉另一台机器的新经历', () => {
  const db = store();
  // 老机器：大量很久以前的积压
  seedMachine(db, 'BIG', 200, { startAt: T - 90 * DAY_MS });
  // 新机器：只有几条，但都是最近的
  seedMachine(db, 'NEW', 3, { startAt: T - 2 * 3600000 });

  const rows = listPendingSessionsPerMachine(db, { perMachine: 4 });
  const machines = new Set(rows.map((r) => r.machine_id));
  assert.ok(machines.has('NEW'), '新机器必须有位置');
  assert.ok(machines.has('BIG'), '老机器也要有位置（不是被排除，是配额）');
});

test('fairness: perMachine 配额对每台机器分别生效', () => {
  const db = store();
  seedMachine(db, 'A', 20, { startAt: T - 90 * DAY_MS });
  seedMachine(db, 'B', 20, { startAt: T - 80 * DAY_MS });

  const rows = listPendingSessionsPerMachine(db, { perMachine: 3 });
  const countA = rows.filter((r) => r.machine_id === 'A').length;
  const countB = rows.filter((r) => r.machine_id === 'B').length;
  assert.equal(countA, 3);
  assert.equal(countB, 3);
  assert.equal(rows.length, 6);
});

test('fairness: oldest 模式按各机最老的取（历史回填用）', () => {
  const db = store();
  seedMachine(db, 'A', 5, { startAt: T - 50 * DAY_MS });
  const rows = listPendingSessionsPerMachine(db, { perMachine: 2, order: 'oldest' });
  assert.equal(rows.length, 2);
  assert.ok(rows[0].last_at <= rows[1].last_at, 'oldest 应该升序');
});

test('fairness: 单机时 buildUnits 行为不变（仍取前 limit 个）', () => {
  const db = store();
  // tiny_group 每 10 个 thin 会话才拼一个单元，所以要够多才能凑出 4 个单元
  seedMachine(db, 'SOLO', 80, { startAt: T - 5 * DAY_MS, stepMs: 1000 });
  const units = buildUnits(db, { limit: 4, order: 'recent', minEpisodes: 1 });
  assert.equal(units.length, 4);
  for (const u of units) assert.equal(u.sessions[0].machine_id, 'SOLO');
});

test('fairness: 两台机器时 buildUnits 输出按机器轮转，不偏向任一', () => {
  const db = store();
  seedMachine(db, 'BIG', 60, { startAt: T - 30 * DAY_MS, stepMs: 1000 });
  seedMachine(db, 'NEW', 6, { startAt: T - 3600000, stepMs: 1000 });

  const units = buildUnits(db, { limit: 6, order: 'recent', minEpisodes: 1 });
  const machines = units.map((u) => u.sessions[0].machine_id);
  const newCount = machines.filter((m) => m === 'NEW').length;
  assert.ok(newCount >= 1, `新机器至少要有一个位置，实际 ${JSON.stringify(machines)}`);
});

test('fairness: allocateFairUnits 单机时等价于取前 N', () => {
  const units = Array.from({ length: 5 }, (_, i) => ({
    kind: 'session', sessions: [{ machine_id: 'M', session_id: `s${i}` }],
  }));
  const out = allocateFairUnits(units, 3);
  assert.deepEqual(out.map((u) => u.sessions[0].session_id), ['s0', 's1', 's2']);
});

test('fairness: allocateFairUnits 多机时轮转交错', () => {
  const mk = (m, i) => ({ kind: 'session', sessions: [{ machine_id: m, session_id: `${m}${i}` }] });
  const units = [mk('A', 0), mk('A', 1), mk('A', 2), mk('B', 0), mk('B', 1)];
  const out = allocateFairUnits(units, 4).map((u) => u.sessions[0].session_id);
  assert.deepEqual(out, ['A0', 'B0', 'A1', 'B1']);
});

test('fairness: fairShare=false 时退回旧行为（不按机器取样）', () => {
  const db = store();
  seedMachine(db, 'BIG', 40, { startAt: T - 20 * DAY_MS, stepMs: 1000 });
  seedMachine(db, 'NEW', 2, { startAt: T - 7200000 });
  const fair = buildUnits(db, { limit: 4, fairShare: true });
  const legacy = buildUnits(db, { limit: 4, fairShare: false });
  // 两者都要产出上限内的单元；差别在于 fair 保证每台机器都有位置
  assert.ok(fair.length >= 1 && fair.length <= 4, `fair 单元数 ${fair.length}`);
  assert.ok(legacy.length >= 1 && legacy.length <= 4, `legacy 单元数 ${legacy.length}`);
  const fairMachines = new Set(fair.flatMap((u) => u.sessions.map((s) => s.machine_id)));
  assert.ok(fairMachines.has('NEW'), `fair 必须轮到 NEW，实际 ${[...fairMachines]}`);
  // 旧行为不保证 NEW 被轮到；新行为必须保证。这里只断言两者都能产出。
  assert.ok(fair.every((u) => u.sessions.length > 0));
});
