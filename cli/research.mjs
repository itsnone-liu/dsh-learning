#!/usr/bin/env node
/**
 * Research run (docs/08 §3): the researcher loop, on demand.
 *
 *   node cli/research.mjs --dry-run           # show the seeds a run would pick
 *   node cli/research.mjs --seeds 6           # real run, real model calls
 *   node cli/research.mjs --seeds 2 --open 0  # failures only, for a quick check
 *
 * Exit codes: 0 ok, 2 model unavailable, 1 hard failure.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { config, isPaused } from '../config.mjs';
import { openStore, ensureEpisodeIndex, listTrail } from '../store/db.mjs';
import { runResearch, selectSeeds } from '../learner/research.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const dryRun = Boolean(arg('dry-run', false));
const seeds = Number(arg('seeds', config.researchSeedsPerRun));
const openPercent = Number(arg('open', config.researchOpenSampleRatio));
// --redo: ignore the 14-day skip list. Used to compare two models on the SAME seeds.
const redo = Boolean(arg('redo', false));

if (isPaused()) {
  console.log(JSON.stringify({ paused: true }));
  process.exit(0);
}

const db = openStore(config.dbPath);
ensureEpisodeIndex(db);

if (dryRun) {
  const picked = selectSeeds(db, { n: seeds, openPercent, respectHistory: !redo });
  console.log(JSON.stringify({
    dryRun: true,
    seeds: picked.map((s) => ({
      kind: s.kind, ref: s.ref, project: s.episode?.project, outcome: s.episode?.outcome,
      objective: String(s.episode?.objective ?? '').slice(0, 90),
    })),
  }, null, 2));
  process.exit(0);
}

const started = Date.now();
const stats = await runResearch(db, config, {
  seeds, openPercent, respectHistory: !redo,
  log: (rec) => console.log(JSON.stringify(rec)),
});
const summary = {
  event: 'research',
  ms: Date.now() - started,
  ...stats,
  trail: listTrail(db, { limit: 5 }).length,
};
mkdirSync(config.home, { recursive: true });
appendFileSync(config.logFile, `${JSON.stringify({ at: new Date().toISOString(), ...summary })}\n`);
console.log(JSON.stringify(summary, null, 2));
process.exit(stats.errors.some((e) => /llm http 401|no API key/.test(e.error)) ? 2 : 0);