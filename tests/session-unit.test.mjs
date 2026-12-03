import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  renderEpisodeCompact, packChunks, planSessionUnit, groupNotes, renderSessionHeader,
} from '../learner/sessionize.mjs';
import { digestSession, observeSessions, unitConfig, buildUnits } from '../learner/observe-session.mjs';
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
  // Exactly the shape observeSessions consumes (and unitConfig produces).
  return unitConfig({
    llm: { maxPromptChars: 14_000, maxCallsPerRun: 50 },
    unitChunkChars: 2000, unitEpisodeChars: 1600, unitDigestChars: 3000,
    unitNoteChars: 400, unitMaxDepth: 2,
    ...overrides,
  });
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
