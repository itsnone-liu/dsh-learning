#!/usr/bin/env node
/**
 * Backfill: learn the accumulated history in session units (docs/08 §2).
 *
 * One-off command, not a cron job. Same code path as the nightly session observer,
 * only with a larger call budget and `order: oldest` so the oldest unlearned work
 * is not starved by today's activity.
 *
 *   node cli/backfill.mjs --dry-run          # what would be learned, zero model calls
 *   node cli/backfill.mjs --budget 200       # real run, hard cap on model calls
 *   node cli/backfill.mjs --budget 200 --batch 8
 *
 * Exit codes: 0 ok, 2 model unavailable, 1 hard failure.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { config, isPaused } from '../config.mjs';
import { openStore, ensureEpisodeIndex, listPendingSessions } from '../store/db.mjs';
import { observeSessions } from '../learner/observe-session.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const dryRun = Boolean(arg('dry-run', false));
const budget = Number(arg('budget', 200));
const batch = Number(arg('batch', 12));
const minEpisodes = Number(arg('min-episodes', 1));

if (isPaused()) {
  console.log(JSON.stringify({ paused: true, hint: 'run: bin/dsh-learning resume' }));
  process.exit(0);
}

const db = openStore(config.dbPath);
const indexBuilt = ensureEpisodeIndex(db);
const pendingAll = listPendingSessions(db, { limit: 10_000, order: 'oldest' });

if (dryRun) {
  const rows = pendingAll.slice(0, batch);
  console.log(JSON.stringify({
    dryRun: true,
    episodeIndexBuilt: indexBuilt,
    pendingSessions: pendingAll.length,
    showing: rows.length,
    units: rows.map((s) => ({
      session: s.session_id.slice(0, 24), project: s.project, episodes: s.episodes,
      unobserved: s.unobserved, learnedUntil: s.learned_until ?? 0,
    })),
  }, null, 2));
  process.exit(0);
}

const started = Date.now();
const stats = await observeSessions(db, config, {
  limit: batch,
  minEpisodes,
  maxCalls: budget,
  order: 'oldest',
  log: (rec) => console.log(JSON.stringify(rec)),
});

const summary = { event: 'backfill', ms: Date.now() - started, episodeIndexBuilt: indexBuilt, ...stats };
mkdirSync(config.home, { recursive: true });
appendFileSync(config.logFile, `${JSON.stringify({ at: new Date().toISOString(), ...summary })}\n`);
console.log(JSON.stringify(summary, null, 2));
process.exit(stats.stopped === 'llm_unavailable' ? 2 : 0);