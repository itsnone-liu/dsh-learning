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
import { openStore, ensureEpisodeIndex, backfillLearnState, noteCounts, getMeta, setMeta } from '../store/db.mjs';
import { runReflection } from '../learner/reflect.mjs';
import { lifecycleCounts } from '../learner/lifecycle.mjs';
import { listOpportunities, updateOpportunityStatus, opportunityCounts } from '../store/opportunity.mjs';
import { runCollect, machineId } from '../collector/collect.mjs';
import { observeSessions } from '../learner/observe-session.mjs';
import { runResearch, researchSeed } from '../learner/research.mjs';
import { proposeTopicGroups, buildTopicSeed } from '../learner/topics.mjs';
import { enforceCapacity, reevaluateCandidates } from '../learner/curate.mjs';
import { recall, logShadow, markShadowSelected, planTieredRecall } from '../recall/recall.mjs';
import { countTiersOf } from '../recall/tiers.mjs';
import { memoryHealth } from '../lib/memory-health.mjs';
import { existsSync } from 'node:fs';

const started = Date.now();

/** 反思间隔用的 meta key（与 cli/reflect.mjs 共用同一份状态）。 */
const REFLECT_LAST_AT_KEY = 'reflect_last_at';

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
/**
 * How many of tonight's episodes get a **model** tier plan.
 *
 * Measured (2026-12-09): one plan call is ~3s of wall clock and one model
 * call. Asking for 20 of them pushed the nightly from **132s to 201s** — a
 * 50% regression in total runtime, and the model calls are NOT free money:
 * they compete with the observe and research stages for the same quota.
 *
 * The plan is a *quality* refinement on top of a working deterministic
 * recall, so it only needs to be sampled, not applied everywhere. The
 * deterministic tiering (which needs no model) still runs on every episode.
 */
const planBudget = Number(process.env.DSH_LEARNING_PLAN_PER_RUN || 4);
const recent = db
  .prepare('SELECT episode_id, objective, machine_id, project FROM episode WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?')
  .all(Date.now() - 86_400_000, shadowBudget);
let shadowLogged = 0;
let plansUsed = 0;
let plansSkipped = 0;
let tierMix = {};
for (const ep of recent) {
  const objective = String(ep.objective ?? '').trim();
  // 2026-12-09: 14 of the last 32 episodes had an empty objective ("?").
  // Asking the model to plan a recall for an empty query is pure waste
  // (and it answers "warm" for every one of them anyway). Skip them.
  const hasQuery = objective.length > 0 && objective !== '?';

  // The model picks the tier and the budget for THIS request — but only for a
  // bounded number of episodes, and only when there is a real query.
  let plan = null;
  if (hasQuery && plansUsed < planBudget) {
    const tierCounts = countTiersOf(db, { machine_id: ep.machine_id, project: ep.project });
    plan = await planTieredRecall({
      query: objective,
      tierCounts,
      config,
      defaultChars: config.recallMaxChars,
      // The operator's ceiling wins: the model picks the tier and the shape,
      // not how much context it is allowed to consume.
      maxChars: config.recallMaxChars,
    });
    if (plan.source === 'model') plansUsed += 1;
  } else if (hasQuery) {
    plansSkipped += 1;
  }

  const out = recall(db, {
    query: objective,
    machine_id: ep.machine_id,
    project: ep.project,
    limit: config.recallTokens,
    maxChars: plan?.chars || config.recallMaxChars,
    plan,
  });
  logShadow(db, { query: objective, picked: out.picked, chars: out.chars, plan });
  // ⚠️ 影子计数，**不是**使用计数（审阅意见 2026-12-09）。
  // 影子召回选中 ≠ Agent 真的用了这条记忆；用影子结果算活跃度会形成
  // "选中→更热→更容易被选中"的自我强化。真实的注入/使用计数由
  // markInjected / markUsed 记录（agent 侧接线后才有）。
  if (out.picked.length) {
    markShadowSelected(db, out.picked.map((p) => p.id));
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
 * 认知线索（方案 §5-2）：Agent 在正常任务里记下的联想。
 *
 * 这里只**观测**它——线索的写入发生在任务中（工具调用），
 * 它的消费发生在研究循环里（作为一个种子）。
 *
 * 单独列出来是因为它不是认知：pending 的线索是**未验证的材料**，
 * 混进 cognition 的统计会让人误以为它已经被验证过。
 */
const notes = {
  counts: Object.fromEntries(noteCounts(db).map((r) => [r.status, r.n])),
  // 今晚被研究过的线索数（runResearch 里推进状态的那些）。
  researched: research.noteSeeds ?? 0,
};

/**
 * 低频反思（方案 §6 / P1-2）。
 *
 * **这是"反思"不是"重构"**：反思重新审视已有体系，结果有五种
 * （sufficient / gap / correction / abstraction / reconstruct），
 * 其中"现有体系足够有效、不做改变"是一等结果。
 * 见 `learner/reflect.mjs`。
 *
 * ⚠️ **不设目标比例**（用户 2026-12-10 纠正）。十次全不产出是正常的，
 * 连续几次都产出也是正常的。**只记录，不考核。**
 *
 * 间隔由 `meta` 表的 `reflect_last_at` 控制（默认每周一次）。
 * 失败（provider 故障 / 解析失败）**不推进间隔** —— 下次还会再试。
 */
const reflection = { ran: false, skipped: null, outcome: null, opportunityCounts: [] };
{
  const lastAt = Number(getMeta(db, REFLECT_LAST_AT_KEY, '0'));
  const intervalMs = config.reflectionIntervalDays * 86_400_000;
  // 有待处理的**反思机会**时优先用它 —— 项目刚完成/遇到瓶颈，
  // 材料最新鲜的时候不该等到下周（方案 §6.3）。
  const opportunities = listOpportunities(db, { limit: 5 });
  const opportunity = opportunities[0] ?? null;
  const due = lastAt === 0 || Date.now() >= lastAt + intervalMs;
  reflection.pending_opportunities = opportunities.length;
  reflection.opportunityCounts = opportunityCounts(db);
  if (!config.reflectionEnabled) {
    reflection.skipped = 'disabled';
  } else if (!due && !opportunity) {
    reflection.skipped = 'not_due';
    reflection.next_at = lastAt + intervalMs;
  } else {
    // ⚠️ 必须传 machine_id —— 否则**跨机防线整个失效**。
    //
    // nightly 收集多台机器的 episode，但**反思是这台机器的 agent 做的**，
    // 所以材料的作用域是本机（+ 事件指定的焦点项目）。
    // 实测（2026-12-10）：不传时 `crossMachineSkipped: 0`，
    // 别的机器的 digest（含路径）全被加载。
    const stats = await runReflection(db, config, {
      opportunity,
      machine_id: machineId(),
    });
    reflection.ran = true;
    reflection.outcome = stats.outcome;
    reflection.action = stats.action ?? null;
    reflection.cognition_id = stats.cognition_id ?? null;
    reflection.note_id = stats.note_id ?? null;
    reflection.error = stats.error ?? null;
    reflection.provider = stats.provider;
    reflection.degraded = stats.degraded;
    reflection.opportunity = opportunity
      ? { id: opportunity.id, type: opportunity.type }
      : null;
    // 只在**真的完成了一次反思**时推进间隔。
    // 失败不推进 ⇒ 下次再试；"不需要改变"推进 ⇒ 它是一次完整的反思。
    // ⚠️ `invalid`（反思结果校验失败）**不算完成**（用户 2026-12-10 审阅第 6 条）。
    // 原来它不在排除列表里 ⇒ 一次没通过校验的反思推进了间隔 ⇒ 下周不再试。
    const completed = stats.outcome
      && !['error', 'parse_error', 'invalid', 'provider_blocked', 'skipped']
        .includes(stats.outcome);
    if (completed) {
      setMeta(db, REFLECT_LAST_AT_KEY, Date.now());
      reflection.next_at = Date.now() + intervalMs;
      // 用掉的那个机会标记为已处理（避免每晚重复提交同一件事）。
      if (opportunity) {
        try { updateOpportunityStatus(db, opportunity.id, 'reviewed'); } catch { /* 尽力而为 */ }
      }
    }
    console.log(
      `[dsh-learning] reflection outcome=${stats.outcome ?? 'none'} ` +
      `action=${stats.action ?? 'none'} error=${stats.error ?? 'none'} ` +
      `opportunity=${opportunity?.id ?? 'none'}`,
    );
  }
}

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
// ⚠️ 2026-12-10（用户评审第 6 条）：**生命周期分布要可见**。
//
// 容量治理现在按生命周期判定（冷却 ≠ 失效），
// 所以必须能看到"有多少条在冷却、有多少条被判定失效" ——
// 否则容量压力下的行为是黑箱。
const lifecycle = lifecycleCounts(db);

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
    // Episodes that got NO model plan: either the query was empty (there is
    // nothing for the model to judge) or the plan budget was spent.
    plansSkipped,
    // Which tiers the picks actually came from — the observable signal that
    // the tiering is doing something.
    tierMix,
  },
  agentMemory,
  observe,
  research,
  topics,
  notes,
  reflection,
  capacity,
  lifecycle,
};
log(summary);
console.log(JSON.stringify(summary, null, 2));
if (agentMemory.status !== 'ok' && agentMemory.status !== 'unavailable') {
  console.error(`[dsh-learning] WARNING agent memory ${agentMemory.status}: pending=${agentMemory.pending}/50 confirmedChars=${agentMemory.confirmedChars}/${agentMemory.budget}`);
}
process.exit(observe.stopped === 'llm_unavailable' ? 2 : 0);