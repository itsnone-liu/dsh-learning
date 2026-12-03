#!/usr/bin/env node
/**
 * Consolidate one project's experience into canonical entries (docs/07 §13).
 *
 *   node cli/curate.mjs --machine mangzhong --project AI-Teaching-Assistant --dry-run
 *   node cli/curate.mjs --machine mangzhong --project AI-Teaching-Assistant --apply
 *   node cli/curate.mjs --all --apply            # every (machine, project, kind) bucket
 */
import { config } from '../config.mjs';
import { openStore } from '../store/db.mjs';
import { consolidateProject } from '../learner/consolidate.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const dryRun = !process.argv.includes('--apply');
const db = openStore(config.dbPath);
const kinds = String(arg('kinds', 'procedure,lesson')).split(',');

const buckets = process.argv.includes('--all')
  ? db.prepare(
    `SELECT machine_id, project FROM cognition
      WHERE status IN ('active','candidate') AND kind IN (${kinds.map(() => '?').join(',')})
      GROUP BY machine_id, project HAVING COUNT(*) >= 2`,
  ).all(...kinds)
  : [{ machine_id: String(arg('machine', '')), project: arg('project', null) }];

const report = [];
for (const b of buckets) {
  const res = await consolidateProject(db, config, {
    machine_id: b.machine_id, project: b.project, kinds, dryRun,
  });
  report.push({ machine: b.machine_id, project: b.project, res });
  for (const r of res) {
    console.log(JSON.stringify({
      project: b.project, kind: r.kind, before: r.before,
      merges: r.merges?.length ?? 0, error: r.error,
      detail: (r.merges ?? []).map((m) => `${m.keep} <- ${m.dropped.join(',')}`),
    }));
  }
}
console.log(JSON.stringify({ event: 'curate', dryRun, buckets: buckets.length, report }, null, 2));
