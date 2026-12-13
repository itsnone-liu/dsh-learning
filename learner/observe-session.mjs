/**
 * Session-level learning (docs/08 §2): one model call per SESSION, not per turn.
 *
 * Why this exists next to learner/observe.mjs: at 3,410 chars per episode and a
 * 14,000-char prompt ceiling, per-episode extraction can only ever see one attempt
 * at a time. It took 57 nights to clear 573 episodes and it structurally could not
 * notice "the same thing failed twice in one session". A session unit costs one
 * call (plus cheap L1 notes for very long sessions) and makes repetition visible.
 *
 * Determinism stays where it belongs: what fits in a chunk (sessionize.mjs), what
 * is evidence (parse.mjs), what may become active (curate.mjs). The model only
 * decides what the session taught.
 * @module dsh-learning/learner/observe-session
 */
import { complete, LlmError, isContentBlocked } from './llm.mjs';
import { SESSION_OBSERVER_SYSTEM, SUMMARIZER_SYSTEM, renderCognition } from './prompts.mjs';
import { planSessionUnit, renderSessionHeader, groupNotes } from './sessionize.mjs';
import { parseObserver } from './parse.mjs';
import { applyCandidate } from './curate.mjs';
import {
  listPendingSessions, listPendingSessionsPerMachine, sessionEpisodes, sessionEpisodesAfter, markSessionLearned,
  markEpisodeObserved, recordStage, searchCognition,
} from '../store/db.mjs';

/** Normalise the unit knobs once, so digestSession and observeSessions agree. */
export function unitConfig(config) {
  return {
    llm: config.llm,
    chunkChars: config.unitChunkChars,
    episodeChars: config.unitEpisodeChars,
    maxDigestChars: config.unitDigestChars,
    noteChars: config.unitNoteChars,
    maxDepth: config.unitMaxDepth,
    maxPromptChars: config.llm.maxPromptChars,
    // 2026-12-13：单个 unit 的硬上限。缺省值让直接调用 digestSession 的
    // 测试/脚本仍能工作（它们没有这两个字段）。
    maxUnitCalls: config.unitMaxCalls ?? 8,
    maxBlocked: config.unitMaxBlocked ?? 2,
  };
}

class BudgetStop extends Error {}
/** 单个 unit 用完自己的调用名额：放弃本 unit，但不标记已学，留待下一晚。 */
class UnitBudgetStop extends Error {}
/** 单个 unit 连续被内容审核拒绝：标记 blocked，让它离开队列，不再每晚重试。 */
class UnitBlockedStop extends Error {}

/** `complete()` returns {text,...}; tests may return a bare string. Accept both. */
const asText = (out) => (typeof out === 'string' ? out : String(out?.text ?? ''));

/**
 * L1: chunk -> note. Only for sessions too big to read in one prompt.
 *
 * Content the provider refuses is bisected, not dropped silently: a 36-episode
 * session must not be lost because one chunk tripped a moderation filter. When a
 * single episode is still refused it is skipped and counted — the caller reports it.
 *
 * 2026-12-13：两级上限防止一个 unit 吃光整晚。
 *   - counters.maxCalls     —— 整轮调用预算（原有）
 *   - counters.unitMaxCalls —— 本 unit 的调用名额（新增）
 * 后者让一个巨大的会话最多花 N 次调用，剩余预算留给后续 unit；被中断的
 * unit 不写 watermark，下一晚重试。
 */
async function notesForChunk(chunk, cfg, completeFn, counters) {
  if (counters.calls >= counters.maxCalls) throw new BudgetStop('call_budget');
  // 只有 observeSessions 会设 unitMaxCalls；直接调 digestSession 的测试/脚本
  // 不设就保持旧行为（只受 maxCalls 约束）。
  if (Number.isFinite(counters.unitMaxCalls) && (counters.unitCalls ?? 0) >= counters.unitMaxCalls) {
    throw new UnitBudgetStop('unit_call_budget');
  }
  counters.calls += 1;
  counters.unitCalls = (counters.unitCalls ?? 0) + 1;
  const system = SUMMARIZER_SYSTEM.replace('{NOTE_CHARS}', String(cfg.noteChars));
  const out = await completeFn(
    `Compress this slice of a session's trace into at most ${cfg.noteChars} characters.\n\n${chunk}`,
    cfg.llm,
    { system },
  );
  const text = asText(out).trim();
  if (text === '') throw new LlmError('empty_response');
  return text.slice(0, cfg.noteChars);
}

/**
 * Compress one chunk, bisecting on provider content blocks.
 * @returns {Promise<{note:string|null, blocked:number}>}
 *
 * 2026-12-13：二分是有代价的。每次被拒都会分裂成两次调用，一个 20 集的
 * 露骨会话可以耗掉 20+ 次调用。所以这里按 unit 计数：连续拒绝达到
 * cfg.maxBlocked 就抛 UnitBlockedStop，由调用方把该 unit 标 blocked。
 */
async function noteWithSalvage(chunk, cfg, completeFn, counters) {
  try {
    return { note: await notesForChunk(chunk, cfg, completeFn, counters), blocked: 0 };
  } catch (error) {
    if (!isContentBlocked(error)) throw error;
    counters.unitBlocked = (counters.unitBlocked ?? 0) + 1;
    if (counters.unitBlocked >= (cfg.maxBlocked ?? 2)) {
      throw new UnitBlockedStop('content_blocked');
    }
    // Split on turn boundaries; a chunk with one turn cannot be salvaged further.
    const parts = chunk.split(/\n(?=TURN )/);
    if (parts.length < 2) return { note: null, blocked: 1 };
    const mid = Math.ceil(parts.length / 2);
    const left = await noteWithSalvage(parts.slice(0, mid).join('\n'), cfg, completeFn, counters);
    const right = await noteWithSalvage(parts.slice(mid).join('\n'), cfg, completeFn, counters);
    const notes = [left.note, right.note].filter(Boolean);
    return {
      note: notes.length ? notes.join(' ') : null,
      blocked: left.blocked + right.blocked,
    };
  }
}

/**
 * Build the text the session observer reads: direct for short sessions, a
 * hierarchical note reduction for long ones.
 * @returns {{mode:'direct'|'chunked', text:string, chars:number, chunks:number, notes:number, depth:number}}
 */
export async function digestSession(session, episodes, cfg, completeFn, counters) {
  const plan = planSessionUnit(session, episodes, {
    chunkChars: cfg.chunkChars,
    episodeChars: cfg.episodeChars,
  });
  if (plan.mode === 'direct') {
    return { mode: 'direct', text: plan.chunks[0], chars: plan.chars, chunks: 1, notes: 0, depth: 0 };
  }

  let notes = [];
  let blocked = 0;
  for (const chunk of plan.chunks) {
    const { note, blocked: b } = await noteWithSalvage(chunk, cfg, completeFn, counters);
    blocked += b;
    if (note) notes.push(note);
  }
  if (notes.length === 0) {
    return { mode: 'blocked', text: '', chars: 0, chunks: plan.chunks.length, notes: 0, depth: 0, blocked };
  }

  let depth = 0;
  while (notes.join('\n').length > cfg.maxDigestChars && depth < cfg.maxDepth) {
    const groups = groupNotes(notes, { maxChars: cfg.maxDigestChars, groupSize: 6 });
    const next = [];
    for (const group of groups) {
      next.push(await notesForChunk(group.join('\n---\n'), cfg, completeFn, counters));
    }
    notes = next;
    depth += 1;
  }
  return {
    mode: 'chunked',
    text: notes.join('\n---\n'),
    chars: notes.join('\n---\n').length,
    chunks: plan.chunks.length,
    notes: notes.length,
    depth,
    blocked,
  };
}

/**
 * Build learning units.
 *
 * Dense sessions get their own unit. Sessions too thin to mean anything alone
 * (1–2 turns, which is most of a real agent's history) are GROUPED: ten one-turn
 * sessions from the same project can show a recurring way of working, while each
 * one alone is guaranteed NONE. Grouping keeps the cost proportional to material
 * instead of to session count (386 units -> ~40).
 */
/**
 * 按机器轮转分配单元（方案 §5-1 学习调度公平性）。
 *
 * 上游已按机器配额取样，但取样后单元数仍可能被某一台机器占满
 * （它可能有更多"密集会话"）。这里做第二层保证：**轮流从每台机器取一个**。
 *
 * 单机时行为与旧实现完全一致（只是取前 limit 个）。
 */
export function allocateFairUnits(units, limit) {
  const byMachine = new Map();
  for (const unit of units) {
    const machine = unit.sessions?.[0]?.machine_id ?? '(unknown)';
    if (!byMachine.has(machine)) byMachine.set(machine, []);
    byMachine.get(machine).push(unit);
  }
  if (byMachine.size <= 1) return units.slice(0, limit);
  const out = [];
  for (let i = 0; out.length < limit; i += 1) {
    let progressed = false;
    for (const bucket of byMachine.values()) {
      if (out.length >= limit) break;
      if (i < bucket.length) { out.push(bucket[i]); progressed = true; }
    }
    if (!progressed) break;
  }
  return out;
}

export function buildUnits(db, {
  limit, order, minEpisodes = 1, groupTiny = true,
  tinySize = 10, denseThreshold = 3, fairShare = true,
} = {}) {
  // fairShare：每台机器各取自己配额内的会话，避免单机积压吃光预算
  // （实测：MINGT 试点时 3737 条外来 backlog 让本机新经历一条都没轮到）。
  const pending = fairShare
    ? listPendingSessionsPerMachine(db, { perMachine: Math.max(limit * 8, 40), order, minEpisodes })
    : listPendingSessions(db, { limit: Math.max(limit * 8, 60), order, minEpisodes });
  const units = [];
  const tiny = [];
  for (const session of pending) {
    if (session.episodes >= denseThreshold) units.push({ kind: 'session', sessions: [session] });
    else tiny.push(session);
  }
  if (!groupTiny || tiny.length === 0) {
    for (const s of tiny) units.push({ kind: 'session', sessions: [s] });
    return allocateFairUnits(units, limit);
  }
  // Group by (machine, project): knowledge from one project must not be mashed into
  // another's, and scope resolution downstream depends on it.
  const buckets = new Map();
  for (const s of tiny) {
    const key = `${s.machine_id}|${s.project}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(s);
  }
  for (const group of buckets.values()) {
    for (let i = 0; i < group.length; i += tinySize) {
      units.push({ kind: 'tiny_group', sessions: group.slice(i, i + tinySize) });
    }
  }
  // Dense units first (they carry the most information per call), then groups —
  // 但最终名额按机器轮转，避免某台机器的密集会话把预算占满。
  return allocateFairUnits(units, limit);
}

/**
 * Learn from pending sessions.
 *
 * @param {object} opts
 * @param {number} opts.limit      sessions per run
 * @param {number} opts.maxCalls   hard cap on model calls (L1 + L2)
 * @param {'recent'|'oldest'} opts.order  nightly learns today's work; backfill learns history
 * @param {boolean} opts.dryRun    build digests, call nothing, write nothing
 */
export async function observeSessions(db, config, {
  limit = 6, maxCalls = config.llm.maxCallsPerRun, order = 'recent',
  dryRun = false, completeFn = complete, log = () => {}, minEpisodes = 1,
  groupTiny = true, groupSize = 10, denseThreshold = 3,
} = {}) {
  const cfg = unitConfig(config);
  const stats = {
    sessions: 0, calls: 0, none: 0, candidates: 0, inserted: 0, reinforced: 0,
    rejected: 0, parseRejected: 0, chunkedSessions: 0, notesUsed: 0, blockedChunks: 0,
    blockedSessions: 0,
    // 2026-12-13：审核阻断事件总数 + 因单 unit 调用上限被放弃的 unit 数。
    // 以前 digest 被 BudgetStop 中断时这两个数都不留痕，日志只剩 call_budget。
    moderationBlocks: 0, unitCapped: 0,
    errors: [], stopped: null, dryRun, order,
  };

  // minEpisodes exists because backlog is long-tailed: learning 378 one-turn sessions
  // costs 378 calls and teaches almost nothing, while 12 dense sessions cover the
  // same amount of material. Cost goes where the information is.
  const units = buildUnits(db, {
    limit, order, minEpisodes, groupTiny, tinySize: groupSize, denseThreshold,
  });
  stats.sessions = units.reduce((n, u) => n + u.sessions.length, 0);
  stats.units = units.length;
  if (units.length === 0) return stats;

  const counters = {
    calls: 0, maxCalls, unitCalls: 0, unitBlocked: 0, unitMaxCalls: cfg.maxUnitCalls,
  };
  let consecutiveErrors = 0;

  for (const unit of units) {
    const session = unit.sessions[0];
    // 每个 unit 重新计自己的调用/阻断名额。
    counters.unitCalls = 0;
    counters.unitBlocked = 0;
    // Episodes for the whole unit, in time order across its sessions.
    const episodes = unit.sessions.flatMap((s) => {
      const learned = sessionEpisodesAfter(db, s.session_id, s.learned_until ?? 0);
      return learned.length ? learned : sessionEpisodes(db, s.session_id);
    }).sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0));
    if (episodes.length === 0) continue;

    let digest;
    try {
      digest = await digestSession(session, episodes, cfg, completeFn, counters);
    } catch (error) {
      stats.moderationBlocks += counters.unitBlocked;
      if (error instanceof BudgetStop) {
        stats.stopped = 'call_budget';
        recordStage(db, {
          episode_id: episodes[episodes.length - 1].episode_id, stage: 'session',
          signal: 'call_budget', value: counters.unitBlocked,
        });
        break;
      }
      if (error instanceof UnitBlockedStop) {
        // 二分重试已经证明这段文本过不了内容审核。继续拆下去只会烧掉整晚预算，
        // 而且该会话没有 watermark，下一晚还会被选中——所以这里必须把它关掉。
        const lastEp = episodes[episodes.length - 1];
        stats.blockedSessions += 1;
        recordStage(db, {
          episode_id: lastEp.episode_id, stage: 'session',
          signal: 'provider_blocked', value: counters.unitBlocked,
        });
        if (!dryRun) {
          // 组 unit 里可能是别的会话触发的审核，直接整组标记会误伤；
          // 单会话 unit 才是确定的，标记 blocked 让它离开队列。
          if (unit.sessions.length === 1) {
            markSessionLearned(db, {
              session_id: session.session_id, machine_id: session.machine_id, project: session.project,
              learned_until: Math.max(...episodes.map((e) => e.ended_at ?? e.started_at ?? 0)),
              episodes_learned: episodes.length, digest_mode: 'blocked', learn_state: 'blocked',
              notes: `provider_content_block: ${counters.unitBlocked} chunks refused by moderation before digest completed`,
            });
            for (const ep of episodes) markEpisodeObserved(db, ep.episode_id);
          }
        }
        log({ session: session.session_id, mode: 'blocked', blocked: counters.unitBlocked, grouped: unit.sessions.length > 1 });
        continue;
      }
      if (error instanceof UnitBudgetStop) {
        // 没学完，但不写 watermark：下一晚还有机会。限制每次的损失即可。
        stats.unitCapped += 1;
        recordStage(db, {
          episode_id: episodes[episodes.length - 1].episode_id, stage: 'session',
          signal: 'unit_call_budget', value: counters.unitCalls,
        });
        log({ session: session.session_id, mode: 'unit_capped', calls: counters.unitCalls });
        continue;
      }
      const message = error instanceof LlmError ? error.message : String(error?.message ?? error);
      stats.errors.push({ session: session.session_id, stage: 'digest', error: message });
      // Only a real model problem may stop the run. A bug in our own code must not
      // be reported as "model unavailable" — that would hide it behind a retry-tomorrow.
      if (error instanceof LlmError && ++consecutiveErrors >= 2) { stats.stopped = 'llm_unavailable'; break; }
      continue;
    }
    stats.moderationBlocks += counters.unitBlocked;
    if (digest.mode === 'chunked') { stats.chunkedSessions += 1; stats.notesUsed += digest.notes; }
    stats.blockedChunks += digest.blocked ?? 0;

    if (digest.mode === 'blocked') {
      // The provider refused every slice of this session. Retrying identical text can
      // never succeed, so the unit is closed with the reason recorded — otherwise it
      // would sit in the pending queue forever and re-burn the budget every night.
      const lastEp = episodes[episodes.length - 1];
      stats.blockedSessions += 1;
      recordStage(db, { episode_id: lastEp.episode_id, stage: 'session', signal: 'provider_blocked', value: digest.blocked });
      if (!dryRun) {
        markSessionLearned(db, {
          session_id: session.session_id, machine_id: session.machine_id, project: session.project,
          learned_until: Math.max(...episodes.map((e) => e.ended_at ?? e.started_at ?? 0)),
          episodes_learned: episodes.length, digest_mode: 'blocked', learn_state: 'blocked',
          notes: 'provider_content_block: input refused by moderation, nothing learned',
        });
        for (const ep of episodes) markEpisodeObserved(db, ep.episode_id);
      }
      log({ session: session.session_id, mode: 'blocked', blocked: digest.blocked });
      continue;
    }

    if (dryRun) { log({ session: session.session_id, mode: digest.mode, chars: digest.chars }); continue; }

    const header = unit.sessions.length === 1
      ? renderSessionHeader(session, episodes)
      : [
        `SESSION GROUP of ${unit.sessions.length} short sessions (same project, ${session.project})`,
        ...unit.sessions.map((s) => `  ${s.session_id} (${s.episodes} turns)`),
        `turns=${episodes.length} — treat these as repeated glimpses of the same working habits`,
      ].join('\n');
    const last = episodes[episodes.length - 1];
    const related = searchCognition(db, last.objective ?? '', {
      limit: 6, machine_id: session.machine_id, project: session.project,
    });
    let body = [
      header,
      '',
      digest.text,
      related.length ? `\nALREADY KNOWN (do not restate; flag contradictions):\n${renderCognition(related)}` : '',
      '\nEmit CAND lines or NONE.',
    ].filter(Boolean).join('\n');
    if (body.length > cfg.maxPromptChars) {
      // Last resort: the header and the tail are what matter; middle turns go.
      const room = cfg.maxPromptChars - header.length - 400;
      body = `${header}\n\n${digest.text.slice(-room)}\n${related.length ? `\nALREADY KNOWN:\n${renderCognition(related)}` : ''}\nEmit CAND lines or NONE.`;
      recordStage(db, { episode_id: last.episode_id, stage: 'session', signal: 'digest_truncated', value: body.length });
    }

    if (counters.calls >= counters.maxCalls) { stats.stopped = 'call_budget'; break; }
    counters.calls += 1;
    let out;
    let raw;
    try {
      raw = await completeFn(body, cfg.llm, { system: SESSION_OBSERVER_SYSTEM });
      out = asText(raw);
    } catch (error) {
      if (isContentBlocked(error) && !dryRun) {
        // Same wall as the chunk path: the provider refuses this session's text, so it
        // is closed as 'blocked' instead of sitting in the queue and re-burning budget
        // every night. (Observed on 芒种's AI-Teaching-Assistant sessions.)
        stats.blockedSessions += 1;
        recordStage(db, { episode_id: last.episode_id, stage: 'session', signal: 'provider_blocked', value: 0 });
        markSessionLearned(db, {
          session_id: session.session_id, machine_id: session.machine_id, project: session.project,
          learned_until: Math.max(...episodes.map((e) => e.ended_at ?? e.started_at ?? 0)),
          episodes_learned: episodes.length, digest_mode: digest.mode, learn_state: 'blocked',
          notes: 'provider_content_block on the observation call',
        });
        for (const ep of episodes) markEpisodeObserved(db, ep.episode_id);
        log({ session: session.session_id, mode: digest.mode, blocked: true });
        continue;
      }
      const message = error instanceof LlmError
        ? `${error.message}${error.status ? ` (${error.status})` : ''}`
        : String(error?.message ?? error);
      stats.errors.push({ session: session.session_id, stage: 'observe', error: message });
      recordStage(db, { episode_id: last.episode_id, stage: 'session', signal: 'llm_error', value: 0 });
      if (++consecutiveErrors >= 2) { stats.stopped = 'llm_unavailable'; break; }
      continue;
    }

    if (out.trim() === '') {
      // Empty is not "nothing to learn" — it is a broken call (docs/07 pitfall 2).
      stats.errors.push({ session: session.session_id, stage: 'observe', error: 'empty_response' });
      recordStage(db, { episode_id: last.episode_id, stage: 'session', signal: 'empty_response', value: 0 });
      if (++consecutiveErrors >= 2) { stats.stopped = 'llm_empty_responses'; break; }
      continue;
    }

    // Only a NON-EMPTY answer proves the model is healthy: resetting the counter on
    // an empty reply (the HTTP call succeeded) made "two empty answers in a row"
    // impossible to detect — verified failure, now covered by a test.
    consecutiveErrors = 0;

    const parsed = parseObserver(out);
    stats.parseRejected += parsed.rejected.length;
    if (parsed.none) stats.none += 1;
    stats.candidates += parsed.candidates.length;

    for (const candidate of parsed.candidates) {
      const res = applyCandidate(db, candidate, {
        machine_id: session.machine_id,
        project: session.project,
        episode_id: last.episode_id,
      });
      if (res.action === 'inserted' || res.action === 'saved') stats.inserted += 1;
      else if (res.action === 'reinforced') stats.reinforced += 1;
      else stats.rejected += 1;
    }

    // The watermark is the contract that makes a re-run free: nothing is re-learned
    // unless the session grew past this point.
    const watermark = Math.max(...episodes.map((e) => e.ended_at ?? e.started_at ?? 0));
    // Coverage is not comprehension (review 2026-12-03-2 §4): a session whose episodes
    // are all "observed" may have taught nothing, or may have lost slices to the
    // provider filter. The state is recorded so the queue can never be mistaken for
    // "everything was understood".
    const learnState = (parsed.candidates.length > 0
      ? 'understood'
      : (digest.blocked ?? 0) > 0 ? 'partial' : 'nothing');
    for (const s of unit.sessions) {
      const own = episodes.filter((e) => e.session_id === s.session_id);
      markSessionLearned(db, {
        session_id: s.session_id,
        machine_id: s.machine_id,
        project: s.project,
        learned_until: own.length ? Math.max(...own.map((e) => e.ended_at ?? e.started_at ?? 0)) : 0,
        episodes_learned: own.length,
        digest_mode: digest.mode,
        learn_state: learnState,
        notes: (unit.sessions.length > 1 ? `grouped: ${unit.sessions.length} sessions; ` : '') + digest.text.slice(0, 3800),
      });
    }
    for (const ep of episodes) markEpisodeObserved(db, ep.episode_id);
    recordStage(db, {
      episode_id: last.episode_id,
      stage: 'session',
      signal: digest.blocked ? 'partial_block' : (parsed.candidates.length ? 'candidates' : 'none'),
      value: parsed.candidates.length,
    });
    log({
      session: session.session_id, mode: digest.mode, chars: digest.chars,
      candidates: parsed.candidates.length, none: parsed.none,
    });
  }

  stats.calls = counters.calls;
  return stats;
}