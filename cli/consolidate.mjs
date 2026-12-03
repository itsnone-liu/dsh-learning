#!/usr/bin/env node
/**
 * Consolidate near-duplicate experience (docs/07 §13).
 *
 *   node cli/consolidate.mjs --dry-run            # what would merge
 *   node cli/consolidate.mjs --threshold 0.6      # apply
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { config } from '../config.mjs';
import { openStore, rebuildIndex } from '../store/db.mjs';
import { consolidateCognition } from '../learner/curate.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const dryRun = Boolean(arg('dry-run', false));
const threshold = Number(arg('threshold', 0.6));
const db = openStore(config.dbPath);
const stats = consolidateCognition(db, { threshold, dryRun });
if (!dryRun) rebuildIndex(db);
const summary = { event: 'consolidate', threshold, dryRun, ...stats, retired: stats.retired };
mkdirSync(config.home, { recursive: true });
if (!dryRun) appendFileSync(config.logFile, `${JSON.stringify({ at: new Date().toISOString(), ...summary })}\n`);
console.log(JSON.stringify(summary, null, 2));
