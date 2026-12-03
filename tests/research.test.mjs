import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, upsertEpisode, recordTrail, listTrail, setMeta } from '../store/db.mjs';
import { selectSeeds, researchSeed, runResearch, applyConclusion, makeTools } from '../learner/research.mjs';
import { parseResearch, ALL_KINDS, KIND_MAX_CHARS } from '../learner/parse.mjs';
import { initialStatus } from '../learner/curate.mjs';

const mk = () => openStore(join(mkdtempSync(join(tmpdir(), 'dshl-research-')), 'learning.db'));

function ep(n, { session = 'sA', outcome = 'ok', project = 'proj', digest = 'bash:aaa' } = {}) {
  return {
    episode_id: `${session}#t${n}`, session_id: session, machine_id: 'm1', project,
    // Recent, not fixed: selectSeeds looks at a rolling window (default 30 days).
    started_at: Date.now() - 3_600_000 + n * 60_000,
    ended_at: Date.now() - 3_600_000 + n * 60_000 + 1000,
    objective: `objective ${n}`, result: `result ${n}`,
    attempts: JSON.stringify([{ seq: 1, name: 'bash', digest, args: 'ls', isError: outcome === 'failed' }]),
    outcome, evidence_refs: JSON.stringify([{ session_id: session, seq: n }]), raw_bytes: 10,
  };
}

const cfg = {
  llm: { maxPromptChars: 14_000, models: { research: 'strong-model' }, model: 'flash' },
  researchRounds: 2, researchCallsPerSeed: 6, researchEvidenceChars: 6000,
  researchSeedsPerRun: 4, researchOpenSampleRatio: 40,
};

test('the researcher protocol parser accepts the two shapes and rejects the rest', () => {
  const plan = parseResearch('{"question":"q","calls":[{"tool":"cog.search","args":{"q":"x"}}]}');
  assert.equal(plan.question, 'q');
  assert.equal(plan.calls.length, 1);
  const done = parseResearch('```json\n{"conclude":{"type":"NOTHING"}}\n```');
  assert.equal(done.conclude.type, 'NOTHING');
  assert.equal(parseResearch('I think we should look at ...').error, 'not_json');
});

test('abstract kinds exist and carry a larger body budget', () => {
  assert.ok(ALL_KINDS.has('insight'));
  assert.ok(ALL_KINDS.has('methodology'));
  assert.ok(KIND_MAX_CHARS.methodology > KIND_MAX_CHARS.insight);
});

test('an insight needs evidence from two sessions; one session stays candidate', () => {
  const one = initialStatus({ kind: 'insight', confidence: 0.8, evidence: ['s1:3'] }, { distinctSessions: 1, distinctProjects: 1 });
  assert.equal(one.status, 'candidate');
  assert.equal(one.reason, 'insight_needs_two_sessions');
  const two = initialStatus({ kind: 'insight', confidence: 0.8, evidence: ['s1:3', 's2:9'] }, { distinctSessions: 2, distinctProjects: 1 });
  assert.equal(two.status, 'active');
});

test('a methodology needs 3 sessions or 2 projects — and reaches active without a human', () => {
  const weak = initialStatus({ kind: 'methodology', confidence: 0.8, evidence: ['s1:1', 's2:2'] }, { distinctSessions: 2, distinctProjects: 1 });
  assert.equal(weak.status, 'candidate');
  const sessions = initialStatus({ kind: 'methodology', confidence: 0.8, evidence: ['s1:1', 's2:2', 's3:3'] }, { distinctSessions: 3, distinctProjects: 1 });
  assert.equal(sessions.status, 'active');
  const projects = initialStatus({ kind: 'methodology', confidence: 0.8, evidence: ['s1:1', 's2:2'] }, { distinctSessions: 2, distinctProjects: 2 });
  assert.equal(projects.status, 'active');
});

test('seeds mix failures with an open sample of ordinary successful work', () => {
  const db = mk();
  for (let i = 0; i < 6; i += 1) upsertEpisode(db, ep(i, { session: 'sF', outcome: 'failed' }));
  for (let i = 0; i < 12; i += 1) upsertEpisode(db, ep(i, { session: `sOk${i}` }));
  const seeds = selectSeeds(db, { n: 6, openPercent: 40, day: '2026-12-03' });
  const kinds = seeds.map((s) => s.kind);
  assert.ok(kinds.includes('open_sample'), 'successful work must be sampled');
  assert.ok(kinds.includes('unexplained_failure'));
  // deterministic per day: same day, same seeds
  const again = selectSeeds(db, { n: 6, openPercent: 40, day: '2026-12-03' });
  assert.deepEqual(again.map((s) => s.ref), seeds.map((s) => s.ref));
});

test('the loop calls tools, records every turn, and honours the call cap', async () => {
  const db = mk();
  for (let i = 0; i < 4; i += 1) upsertEpisode(db, ep(i, { session: 'sA' }));
  let n = 0;
  const completeFn = async () => {
    n += 1;
    if (n <= 1) return { text: JSON.stringify({ question: 'did this fail before?', calls: [{ tool: 'ep.search', args: { q: 'objective' } }] }) };
    return { text: JSON.stringify({ conclude: { type: 'NOTHING' } }) };
  };
  const seed = { kind: 'open_sample', ref: 'sA#t1', episode: db.prepare('SELECT * FROM episode LIMIT 1').get() };
  const res = await researchSeed(db, cfg, seed, { completeFn, rounds: 3 });
  assert.equal(res.conclusion, 'NOTHING');
  assert.equal(res.toolCalls, 1);
  const trail = listTrail(db, { seedRef: 'sA#t1' });
  assert.ok(trail.some((r) => r.tool === 'ep.search' && r.hits >= 1));
  assert.ok(trail.some((r) => r.conclusion === 'NOTHING'));
});

test('a conclusion becomes cognition through the normal gate, with boundary and counterexample', async () => {
  const db = mk();
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, ep(i, { session: 'sA' }));
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, ep(i, { session: 'sB', project: 'other' }));
  const completeFn = async () => ({
    text: JSON.stringify({
      conclude: {
        type: 'METHODOLOGY', kind: 'methodology', scope: 'project', confidence: 0.75,
        content: '在验证一个改动前先跑完整测试套件，再提交；两端项目都因此避免了回归。',
        boundary: '只在测试套件本身可靠时成立',
        counterexample: '搜过 session sC：该处无测试，改动直接上生产',
        evidence: ['sA:1', 'sB:1', 'sB:2'],
      },
    }),
  });
  const seed = { kind: 'open_sample', ref: 'sA#t1', episode: db.prepare('SELECT * FROM episode LIMIT 1').get() };
  const res = await researchSeed(db, cfg, seed, { completeFn });
  assert.equal(res.conclusion, 'METHODOLOGY');
  const row = db.prepare('SELECT kind, status, content, counterexamples FROM cognition WHERE id = ?').get(res.cognition_id);
  assert.equal(row.kind, 'methodology');
  assert.equal(row.status, 'active', 'no human gate: evidence span decides');
  assert.match(row.counterexamples, /sC/);
});

test('tools are read-only and cannot be tricked into writing', () => {
  const db = mk();
  upsertEpisode(db, ep(1));
  const tools = makeTools(db, { maxChars: 2000 });
  const before = db.prepare('SELECT COUNT(*) AS c FROM cognition').get().c;
  tools['ep.search']({ q: 'objective' });
  tools['cog.search']({ q: 'anything' });
  tools.stats({});
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cognition').get().c, before);
});

test('a parse failure ends the seed without writing cognition', async () => {
  const db = mk();
  upsertEpisode(db, ep(1));
  const seed = { kind: 'open_sample', ref: 'sA#t1', episode: db.prepare('SELECT * FROM episode LIMIT 1').get() };
  const res = await researchSeed(db, cfg, seed, { completeFn: async () => ({ text: 'Sure, let me think about it.' }) });
  assert.equal(res.error, 'parse:not_json');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cognition').get().c, 0);
  assert.ok(listTrail(db, { seedRef: 'sA#t1' }).some((r) => r.conclusion === 'parse_error'));
});

test('runResearch counts seeds, calls and conclusions', async () => {
  const db = mk();
  for (let i = 0; i < 4; i += 1) upsertEpisode(db, ep(i, { session: 'sA' }));
  for (let i = 0; i < 4; i += 1) upsertEpisode(db, ep(i, { session: `sB${i}` }));
  const stats = await runResearch(db, cfg, {
    seeds: 3, openPercent: 50, day: '2026-12-03',
    completeFn: async () => ({ text: JSON.stringify({ conclude: { type: 'NOTHING' } }) }),
  });
  assert.equal(stats.seeds, 3);
  assert.equal(stats.calls, 3);
  assert.equal(stats.conclusions.NOTHING, 3);
});
test('an empty or unknown project filter must not look like "nothing exists"', () => {
  const db = mk();
  upsertEpisode(db, ep(1, { session: 'sR', project: 'realproj' }));
  const tools = makeTools(db);
  const emptyProject = tools['ep.search']({ q: 'objective', project: '' });
  assert.ok(emptyProject.hits >= 1, 'project:"" must be treated as "no filter"');
  const unknown = tools['ep.search']({ q: 'objective', project: 'child-memory-mcp' });
  assert.ok(unknown.hits >= 1, 'an unknown project must fall back to searching all projects');
  assert.match(unknown.text, /matched nothing/);
});

test('the conclusion row links to the cognition it produced', async () => {
  const db = mk();
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, ep(i, { session: 'sL' }));
  const seed = { kind: 'open_sample', ref: 'sL#t1', episode: db.prepare('SELECT * FROM episode LIMIT 1').get() };
  const res = await researchSeed(db, cfg, seed, {
    completeFn: async () => ({
      text: JSON.stringify({
        conclude: {
          type: 'NEW_COGMENT', kind: 'procedure', scope: 'project', confidence: 0.7,
          content: '运行测试前先导出 PYTHONPATH=src，否则导入失败',
          evidence: ['sL:1', 'sL:2'],
        },
      }),
    }),
  });
  const trail = db.prepare("SELECT cognition_id FROM research_trail WHERE conclusion='NEW_COGMENT'").get();
  assert.equal(trail.cognition_id, res.cognition_id, 'trail must point at the cognition it created');
});

test('a seed already researched recently is not picked again', () => {
  const db = mk();
  for (let i = 0; i < 6; i += 1) upsertEpisode(db, ep(i, { session: 'sM', outcome: 'failed' }));
  const first = selectSeeds(db, { n: 3, openPercent: 0, day: '2026-12-03' });
  assert.ok(first.length > 0);
  recordTrail(db, { seed_kind: first[0].kind, seed_ref: first[0].ref, conclusion: 'NOTHING' });
  const second = selectSeeds(db, { n: 3, openPercent: 0, day: '2026-12-03' });
  assert.ok(!second.some((s) => s.ref === first[0].ref), 'researched seed must be skipped');
});

test('the night always includes a seed from a non-dominant project', () => {
  const db = mk();
  for (let i = 0; i < 10; i += 1) upsertEpisode(db, ep(i, { session: `big${i}`, project: 'big-project' }));
  for (let i = 0; i < 3; i += 1) upsertEpisode(db, ep(i, { session: `small${i}`, project: 'small-project' }));
  const seeds = selectSeeds(db, { n: 5, openPercent: 0, day: '2026-12-03', foreignSeeds: 1 });
  assert.ok(seeds.some((s) => s.episode.project === 'small-project'), 'need a foreign-project seed');
  const none = selectSeeds(db, { n: 5, openPercent: 0, day: '2026-12-03', foreignSeeds: 0 });
  assert.ok(!none.some((s) => s.kind === 'cross_project'));
});
