#!/usr/bin/env node
/**
 * CLI: collect session logs into episodes.
 *
 *   node cli/collect.mjs [--sessions N] [--bytes N] [--root DIR] [--json]
 *
 * Exits 0 even when nothing new was found (a quiet night is not an error), but
 * exits 1 on a hard failure so cron surfaces it.
 */
import { existsSync } from 'node:fs';
import { config, isPaused } from '../config.mjs';
import { openStore } from '../store/db.mjs';
import { runCollect, machineId } from '../collector/collect.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined ? true : v;
}

if (isPaused()) {
  console.log(JSON.stringify({ paused: true, file: config.pauseFile }));
  process.exit(0);
}

const extraRoot = arg('root', null);
const roots = [config.sessionsRoot, config.archiveRoot, ...config.extraSessionRoots, ...(extraRoot ? [extraRoot] : [])]
  .filter((r) => r && existsSync(r));

if (roots.length === 0) {
  console.error(JSON.stringify({ error: 'no session roots found', tried: [config.sessionsRoot, config.archiveRoot] }));
  process.exit(1);
}

const db = openStore(config.dbPath);
const limits = {
  objectiveChars: config.objectiveChars,
  resultChars: config.resultChars,
  argDigestChars: config.argDigestChars,
  outputHeadChars: config.outputHeadChars,
  outputTailChars: config.outputTailChars,
  maxAttemptsPerEpisode: config.maxAttemptsPerEpisode,
  maxEvidenceRefs: config.maxEvidenceRefs,
};

// One pass per root, each with its own machine identity: a foreign machine's
// sessions must not be recorded as if they happened here.
const perRootStats = roots.map((root) => runCollect(db, {
  roots: [root],
  limits,
  maxSessions: Number(arg('sessions', config.maxSessionsPerRun)),
  maxBytes: Number(arg('bytes', config.maxRawBytesPerRun)),
  machine: config.rootMachines[root] ?? machineId(),
}));
const stats = perRootStats.reduce((acc, s) => ({
  files: acc.files + s.files,
  episodes: acc.episodes + s.episodes,
  inserted: acc.inserted + s.inserted,
  bytes: acc.bytes + s.bytes,
  skipped: [...acc.skipped, ...(s.skipped ?? [])],
}), { files: 0, episodes: 0, inserted: 0, bytes: 0, skipped: [] });

const total = db.prepare('SELECT COUNT(*) AS n FROM episode').get();
const byOutcome = db.prepare('SELECT outcome, COUNT(*) AS n FROM episode GROUP BY outcome').all();

console.log(JSON.stringify({
  roots,
  stats: { ...stats, skipped: stats.skipped.slice(0, 5) },
  store: { episodes: total.n, byOutcome, db: config.dbPath },
}, null, 2));