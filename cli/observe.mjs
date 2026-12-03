#!/usr/bin/env node
/**
 * CLI: run the observer over unobserved episodes.
 *
 *   node cli/observe.mjs [--limit N] [--dry-run]
 *
 * --dry-run still calls the model (you want to see its output) but writes nothing.
 */
import { config, isPaused } from '../config.mjs';
import { openStore } from '../store/db.mjs';
import { observeEpisodes } from '../learner/observe.mjs';
import { enforceCapacity, reevaluateCandidates } from '../learner/curate.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined ? true : v;
}

if (isPaused()) {
  console.log(JSON.stringify({ paused: true }));
  process.exit(0);
}

const db = openStore(config.dbPath);
const stats = await observeEpisodes(db, config, {
  limit: Number(arg('limit', 10)),
  dryRun: process.argv.includes('--dry-run'),
});
const promotion = reevaluateCandidates(db);
const capacity = enforceCapacity(db, {
  maxRecords: config.activeMaxRecords,
  maxChars: config.activeMaxChars,
  retireIdleDays: config.retireIdleDays,
});

const byStatus = db.prepare('SELECT status, kind, COUNT(*) n FROM cognition GROUP BY status, kind').all();
console.log(JSON.stringify({ stats, promotion, capacity, cognition: byStatus }, null, 2));
process.exit(stats.stopped === 'llm_unavailable' ? 2 : 0);