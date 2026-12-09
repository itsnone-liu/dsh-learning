#!/usr/bin/env node
/**
 * Nightly entry point: collect -> observe (bounded) -> report.
 *
 * Runs under `flock -n` from cron (see bin/dsh-learning). It is intentionally a
 * plain script and NOT a DSH plugin: no timers inside a plugin, no extra resident
 * process, and a crash here can never take the Feishu bridge down.
 *
 * Exit codes: 0 ok / quiet, 2 model unavailable (retry tomorrow), 1 hard failure.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { config, isPaused } from '../config.mjs';
import { openStore, ensureEpisodeIndex, backfillLearnState, scopeVisible } from '../store/db.mjs';
import { runCollect, machineId } from '../collector/collect.mjs';
import { observeSessions } from '../learner/observe-session.mjs';
import { runResearch, researchSeed } from '../learner/research.mjs';
import { proposeTopicGroups, buildTopicSeed } from '../learner/topics.mjs';
import { enforceCapacity, reevaluateCandidates } from '../learner/curate.mjs';
import { recall, logShadow, markRecalled, planTieredRecall } from '../recall/recall.mjs';
import { assignTiers } from '../recall/tiers.mjs';
import { memoryHealth } from '../lib/memory-health.mjs';
import { existsSync } from 'node:fs';

const started = Date.now();

function log(record) {
  mkdirSync(config.home, { recursive: true });
  appendFileSync(config.logFile, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
}

if (isPaused()) {
  log({ event: 'paused' });
  console.log(JSON.stringify({ paused: true }));
  process.exit(0);
}

const db = openStore(config.dbPath);

/**
 * How many rows each tier currently holds in this scope — the model needs this
 * to pick a tier that is worth asking for (asking for "archive" when the
 * archive is empty is a wasted turn).
 */
function countTiers(db, machine_id, project) {
  const rows = db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
            confidence, last_recalled_at, recall_count, created_at, updated_at
       FROM cognition WHERE status = 'active'`,
  ).all();
  const visible = rows.filter((r) => scopeVisible(r, { machine_id, project }));
  const tiers = assignTiers(visible, {});
  const out = {};
  for (const v of tiers.values()) out[v.tier] = (out[v.tier] ?? 0) + 1;
  return out;
}

const roots = [config.sessionsRoot, config.archiveRoot, ...config.extraSessionRoots]
  .filter((r) => r && existsSync(r));
if (roots.length === 0) {
  log({ event: 'error', error: 'no_session_roots' });
  process.exit(1);
}

const limits = {
  objectiveChars: config.objectiveChars,
  resultChars: config.resultChars,
  argDigestChars: config.argDigestChars,
  outputHeadChars: config.outputHeadChars,
  outputTailChars: config.outputTailChars,
  maxAttemptsPerEpisode: config.maxAttemptsPerEpisode,
  maxEvidenceRefs: config.maxEvidenceRefs,
};

// One pass per root so a foreign machine's sessions keep their own identity.
const collects = roots.map((root) => runCollect(db, {
  roots: [root],
  limits,
  maxSessions: config.maxSessionsPerRun,
  maxBytes: config.maxRawBytesPerRun,
  machine: config.rootMachines[root] ?? machineId(),
}));
const collect = collects.reduce((acc, c) => ({
  files: acc.files + c.files,
  episodes: acc.episodes + c.episodes,
  inserted: acc.inserted + c.inserted,
  bytes: acc.bytes + c.bytes,
}), { files: 0, episodes: 0, inserted: 0, bytes: 0 });

/**
 * Shadow recall: for each episode collected in THIS run, ask "what would we have
 * injected at the start of this turn?" and record it. Nothing reaches the agent.
 * This is the only honest way to later compare "would have been useful" against
 * "what the agent actually did" (design §9, stage `recalled`).
 *
 * A1 (2026-12-09): three changes over the old flat BM25 recall.
 *   1. The **model plans the tier** — it decides whether this request needs the
 *      archive (a design question) or the cold concrete facts (a debugging
 *      question). The plan degrades to a deterministic default if the provider
 *      is unavailable, so a bad night costs recall quality, not the run.
 *   2. **markRecalled** is now actually called. Before this, `recall_count` was
 *      0 for all 99 rows in the real library — nothing had ever incremented it —
 *      so the frequency half of the tiering had no signal at all and every row
 *      tiered as "cold".
 *   3. The char budget follows the plan (the model says how much it deserves).
 */
const shadowBudget = Number(process.env.DSH_LEARNING_SHADOW_PER_RUN || 20);
const recent = db
  .prepare('SELECT episode_id, objective, machine_id, project FROM episode WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?')
  .all(Date.now() - 86_400_000, shadowBudget);
let shadowLogged = 0;
let plansUsed = 0;
let tierMix = {};
for (const ep of recent) {
  // The model picks the tier and the budget for THIS request. One call per
  // episode is bounded by shadowBudget, and the whole thing is off if the
  // provider is down (planRecall never throws — it returns a fallback).
  const tierCounts = countTiers(db, ep.machine_id, ep.project);
  const plan = await planTieredRecall({
    query: ep.objective ?? '',
    tierCounts,
    config,
    defaultChars: config.recallMaxChars,
  });
  if (plan.source === 'model') plansUsed += 1;

  const out = recall(db, {
    query: ep.objective ?? '',
    machine_id: ep.machine_id,
    project: ep.project,
    limit: config.recallTokens,
    maxChars: plan.chars || config.recallMaxChars,
    plan,
  });
  logShadow(db, { query: ep.objective ?? '', picked: out.picked, chars: out.chars, plan });
  // Count the use — this is what gives the tiering its frequency signal.
  if (out.picked.length) {
    markRecalled(db, out.picked.map((p) => p.id));
    shadowLogged += 1;
  }
  for (const [t, n] of Object.entries(out.tiers ?? {})) tierMix[t] = (tierMix[t] ?? 0) + n;
}

/**
 * The agent's OWN memory store is a dependency of this whole project: if it is
 * congested, everything learned here cannot be written where the working agent
 * will look. Probe it read-only and surface the problem in the same log line.
 */
const agentMemory = memoryHealth();

// Session units (docs/08 §2): one call per session instead of one per turn. The
// episode-level observer (learner/observe.mjs) is kept for `--legacy` style single
// turn debugging, but cron uses this path: it is the only one that can see a
// session repeat a failure.
ensureEpisodeIndex(db);
backfillLearnState(db);
const observe = await observeSessions(db, config, { limit: config.sessionUnitsPerRun });

/**
 * Researcher loop (docs/08 §3): a handful of seeds per night, on the pro model.
 * It runs after observation so it can read what tonight taught, and it is bounded by
 * seeds rather than by time — a night with three seeds costs about a minute.
 */
const research = await runResearch(db, config, { seeds: config.researchSeedsPerRun });

/**
 * Topic units (docs/07 §12): the only unit that can ever produce cross-project
 * evidence, because it starts from a claim rather than from a session. One group per
 * night keeps it cheap; the researcher still has to find instances in another project
 * before anything becomes a methodology.
 */
const topics = { groups: 0, research: [], skipped_recent: 0 };
if (config.topicResearchPerRun > 0) {
  const machines = db.prepare(
    "SELECT DISTINCT machine_id FROM cognition WHERE machine_id IS NOT NULL",
  ).all().map((r) => r.machine_id);
  // 2026-12-07 修：topic 种子**绕过了 respectHistory**——
  // selectSeeds 里有"14 天内研究过的种子不再选"的检查，但 topic 走的是
  // proposeTopicGroups → buildTopicSeed 这条路，没有那个检查。实测
  // model_topic_1 被研究了 **23 次**，每次都 NOTHING —— 预算全花在
  // 重复确认同一件事上。
  //
  // 现在：跳过最近研究过的 topic 种子（可配天数）。
  const topicCooldownMs = (config.topicResearchCooldownDays ?? 14) * 86_400_000;
  const recentlyResearched = new Set(
    db.prepare(
      'SELECT DISTINCT seed_ref FROM research_trail WHERE seed_kind = ? AND at >= ?',
    ).all('topic', Date.now() - topicCooldownMs).map((r) => r.seed_ref),
  );
  for (const machine of machines.slice(0, config.topicResearchPerRun)) {
    const groups = await proposeTopicGroups(db, config, { machine_id: machine });
    const pick = groups.sort((a, b) => b.members.length - a.members.length).slice(0, 1);
    for (const group of pick) {
      if (recentlyResearched.has(group.id)) {
        topics.skipped_recent += 1;
        log({ event: 'topic_skipped', topic: group.id, machine, reason: 'researched recently' });
        continue;
      }
      const res = await researchSeed(db, config, buildTopicSeed(db, group), {});
      topics.research.push({ topic: group.id, machine, conclusion: res.conclusion, cognition: res.cognition_id });
    }
    topics.groups += pick.length;
  }
}
const promotion = reevaluateCandidates(db);
const capacity = enforceCapacity(db, {
  maxRecords: config.activeMaxRecords,
  maxChars: config.activeMaxChars,
  retireIdleDays: config.retireIdleDays,
});

const summary = {
  event: 'nightly',
  promotion,
  ms: Date.now() - started,
  collect: { files: collect.files, episodes: collect.episodes, inserted: collect.inserted, bytes: collect.bytes },
  shadowRecall: {
    candidates: recent.length,
    withHits: shadowLogged,
    // How many of the model's tier plans actually came from the provider
    // (the rest fell back to the deterministic default).
    plansFromModel: plansUsed,
    // Which tiers the picks actually came from — the observable signal that
    // the tiering is doing something.
    tierMix,
  },
  agentMemory,
  observe,
  research,
  topics,
  capacity,
};
log(summary);
console.log(JSON.stringify(summary, null, 2));
if (agentMemory.status !== 'ok' && agentMemory.status !== 'unavailable') {
  console.error(`[dsh-learning] WARNING agent memory ${agentMemory.status}: pending=${agentMemory.pending}/50 confirmedChars=${agentMemory.confirmedChars}/${agentMemory.budget}`);
}
process.exit(observe.stopped === 'llm_unavailable' ? 2 : 0);