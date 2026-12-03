#!/usr/bin/env node
/**
 * Topic units: cluster stored cognition, then ask the researcher whether a cluster is
 * one transferable practice (docs/07 §11.4).
 *
 *   node cli/topics.mjs --dry-run           # clusters and their projects, no model
 *   node cli/topics.mjs --research 3        # research the 3 richest clusters
 *   node cli/topics.mjs --machine mangzhong # only one machine (isolation)
 *
 * Exit codes: 0 ok, 2 model unavailable, 1 hard failure.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { config, isPaused } from '../config.mjs';
import { openStore, ensureEpisodeIndex } from '../store/db.mjs';
import { clusterCognition, buildTopicSeed, proposeTopicGroups } from '../learner/topics.mjs';
import { researchSeed } from '../learner/research.mjs';
import { machineId } from '../collector/collect.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const dryRun = Boolean(arg('dry-run', false));
const want = Number(arg('research', 0));
const threshold = Number(arg('threshold', 0.42));
const minSize = Number(arg('min-size', 2));
const kinds = String(arg('kinds', 'insight,methodology,lesson,procedure,preference')).split(',');
// mode=model: the model says which claims are the same practice (default).
// mode=cluster: the deterministic bigram clustering only, no model judgement.
const mode = String(arg('mode', 'model'));

if (isPaused()) { console.log(JSON.stringify({ paused: true })); process.exit(0); }

const db = openStore(config.dbPath);
ensureEpisodeIndex(db);

const machines = arg('machine', null)
  ? [String(arg('machine', null))]
  : db.prepare('SELECT DISTINCT machine_id FROM cognition WHERE machine_id IS NOT NULL').all().map((r) => r.machine_id);

const report = [];
for (const machine of machines) {
  const clusters = clusterCognition(db, { machine_id: machine, threshold, minSize, kinds });
  report.push({
    machine,
    clusters: clusters.length,
    multiProject: clusters.filter((c) => c.projects.length >= 2).length,
    top: clusters
      .sort((a, b) => b.members.length - a.members.length)
      .slice(0, 6)
      .map((c) => ({
        id: c.id, claims: c.members.length, projects: c.projects,
        sample: String(c.members[0].content).slice(0, 110),
      })),
  });
}

if (dryRun) {
  const modelGroups = [];
  if (mode === 'model') {
    for (const machine of machines) {
      const groups = await proposeTopicGroups(db, config, { machine_id: machine });
      modelGroups.push({
        machine,
        groups: groups.map((g) => ({
          id: g.id, practice: g.practice, projects: g.projects,
          claims: g.members.map((m) => `${m.id}: ${String(m.content).slice(0, 80)}`),
        })),
      });
    }
  }
  console.log(JSON.stringify({ dryRun: true, mode, machine: machineId(), report, modelGroups }, null, 2));
  process.exit(0);
}

const started = Date.now();
const stats = { event: 'topics', machines: machines.length, clusters: 0, research: [] };
for (const machine of machines) {
  const clusters = mode === 'model'
    ? (await proposeTopicGroups(db, config, { machine_id: machine }))
      .sort((a, b) => b.members.length - a.members.length)
      .slice(0, want || 0)
    : clusterCognition(db, { machine_id: machine, threshold, minSize, kinds })
      .sort((a, b) => b.members.length - a.members.length)
      .slice(0, want || 0);
  stats.clusters += clusters.length;
  for (const cluster of clusters) {
    const seed = buildTopicSeed(db, cluster);
    const res = await researchSeed(db, config, seed, {});
    stats.research.push({
      topic: seed.ref, claims: cluster.members.length, projects: cluster.projects,
      conclusion: res.conclusion, cognition: res.cognition_id,
    });
    console.log(JSON.stringify(stats.research.at(-1)));
  }
}
stats.ms = Date.now() - started;
mkdirSync(config.home, { recursive: true });
appendFileSync(config.logFile, `${JSON.stringify({ at: new Date().toISOString(), ...stats })}\n`);
console.log(JSON.stringify(stats, null, 2));
