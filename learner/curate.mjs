/**
 * Curator: the deterministic gate between "a model suggested something" and
 * "the agent may rely on it".
 *
 * Every rule here is falsifiable and testable without a model:
 *   - a candidate with no evidence is refused;
 *   - a candidate of kind `hypothesis` is NEVER promoted, whatever its confidence;
 *   - env_fact needs a *verified* check before it becomes active (a later episode
 *     where the same path/command succeeded), because a hallucinated path is worse
 *     than no memory at all;
 *   - near-duplicates reinforce instead of piling up (the diagnosis: 363/400 rows,
 *     241% over the char budget, and a write path that had to start refusing);
 *   - the active set has a hard record + char ceiling, so learning cannot make the
 *     store unusable over months.
 * @module dsh-learning/learner/curate
 */
import { createHash } from 'node:crypto';
import {
  findNearDuplicate,
  insertCognition,
  recordStage,
} from '../store/db.mjs';
import { tokenizeBigram, jaccard } from '../lib/bigram.mjs';
import { unifiedTensionCandidates, recordHeuristicTension } from './tension.mjs';
import { ABSTRACT_KINDS } from './parse.mjs';

export function cognitionId({ kind, scope, machine_id = '', project = '', content }) {
  const h = createHash('sha1')
    .update(`${kind}|${scope}|${machine_id}|${project}|${content.replace(/\s+/g, ' ').trim()}`)
    .digest('hex')
    .slice(0, 12);
  return `cog_${h}`;
}

/**
 * Decide the initial status for a candidate.
 * @returns {{status: 'candidate'|'active', reason: string}}
 */
export function initialStatus(candidate, {
  verifiedEvidence = 0, distinctSessions = 1, distinctProjects = 0,
} = {}) {
  if (!candidate.evidence?.length) return { status: 'candidate', reason: 'no_evidence' };
  if (candidate.kind === 'hypothesis') return { status: 'candidate', reason: 'hypothesis_never_auto' };
  if (candidate.confidence < 0.5) return { status: 'candidate', reason: 'low_confidence' };
  if (candidate.kind === 'env_fact') {
    return verifiedEvidence > 0
      ? { status: 'active', reason: 'env_fact_verified_later' }
      : { status: 'candidate', reason: 'env_fact_unverified' };
  }
  if (candidate.kind === 'procedure') {
    // A procedure needs corroboration: either two independent sessions, or a later
    // episode where the same route succeeded. One confident narrative is not enough
    // — that is exactly how "advice that sounds right" enters a memory store.
    return (candidate.confidence >= 0.75 && (distinctSessions >= 2 || verifiedEvidence > 0))
      ? { status: 'active', reason: 'procedure_corroborated' }
      : { status: 'candidate', reason: 'procedure_needs_corroboration' };
  }
  if (candidate.kind === 'preference' && candidate.confidence >= 0.7) {
    return { status: 'active', reason: 'preference_confident' };
  }
  if (candidate.kind === 'lesson' && candidate.confidence >= 0.8) {
    return { status: 'active', reason: 'lesson_confident' };
  }
  // Abstract kinds (docs/08 §4, user decision 2026-12-03): no human gate — the
  // evidence span is the gate. Two sessions for an insight, three sessions or two
  // projects for a methodology. The review's warning is honoured where it belongs:
  // this is a MINIMUM, and the researcher prompt must also carry the boundary and a
  // counterexample it looked for (see learner/research.mjs), not just a count.
  if (candidate.kind === 'insight') {
    if (candidate.confidence < 0.5) return { status: 'candidate', reason: 'low_confidence' };
    return distinctSessions >= 2
      ? { status: 'active', reason: 'insight_two_sessions' }
      : { status: 'candidate', reason: 'insight_needs_two_sessions' };
  }
  if (candidate.kind === 'methodology') {
    if (candidate.confidence < 0.5) return { status: 'candidate', reason: 'low_confidence' };
    return (distinctSessions >= 3 || distinctProjects >= 2)
      ? { status: 'active', reason: 'methodology_cross_session' }
      : { status: 'candidate', reason: 'methodology_needs_cross_project' };
  }
  // 2026-12-07 第 0 步：`framework` —— 与 methodology 并列，来自**类比**。
  //
  // 它的门槛与 methodology **完全不同**，这是刻意的：
  //   methodology 靠"跨经历佐证"成立 → 3 个 session 或 2 个项目
  //   framework   靠"结构映射有效"成立 → 必须推出**当前体系推不出的**、
  //                且**可被数据检验**的新问题
  //
  // 为什么不能用 methodology 的门槛：一个类比借来的框架，即使在我们自己的经历里
  // 出现过很多次，也可能是**套错的**——它解释得了旧问题，不代表它能推出新问题。
  // 反过来，一个只有 1 个 session 支持但能推出可检验新问题的框架，
  // 恰恰是认知重构最该保留的产物。
  //
  // ⚠️ 但"能推出可检验新问题"目前**无法自动判定**——它需要有人（人或模型）
  // 判断"这个问题是不是当前体系推不出的"。所以现在：
  //   - 有 new_question 字段 → 进 candidate（等人工/后续判定）
  //   - 没有 → 直接拒（一个说不出新问题的框架不是框架，是包装）
  //
  // 这条保守是有意的：框架是"看起来深刻但没用"的高发区，宁可慢不可滥。
  if (candidate.kind === 'framework') {
    if (candidate.confidence < 0.5) return { status: 'candidate', reason: 'low_confidence' };
    if (!candidate.new_question || !String(candidate.new_question).trim()) {
      return { status: 'candidate', reason: 'framework_without_new_question' };
    }
    return { status: 'candidate', reason: 'framework_pending_validation' };
  }
  return { status: 'candidate', reason: 'below_threshold' };
}

/**
 * Does a LATER episode independently confirm the fact's key token?
 *
 * The `after` bound is not decoration: without it the candidate's own source
 * episode matches, so every env_fact self-verifies and the "verified before
 * active" rule becomes a no-op. Verified by test `env_fact does not verify
 * against its own episode`.
 */
export function verifiedByLaterEpisode(db, candidate, { machine_id, project, after = 0, excludeEpisode = null }) {
  const probe = extractProbe(candidate.content);
  if (!probe) return 0;
  const rows = db
    .prepare(
      `SELECT COUNT(*) AS n FROM episode
        WHERE machine_id = ? AND (project = ? OR ? = '')
          AND outcome = 'ok'
          AND started_at > ?
          AND (? IS NULL OR episode_id <> ?)
          AND (attempts LIKE ? OR result LIKE ?)`,
    )
    .get(machine_id, project ?? '', project ?? '', after, excludeEpisode, excludeEpisode,
      `%${probe}%`, `%${probe}%`);
  return rows?.n ?? 0;
}

/**
 * The probe is the most concrete token in the content: a path, a port, a repo id.
 * Facts without one are not verifiable, so they cannot reach `active`.
 */
export function extractProbe(content) {
  const text = String(content ?? '');
  const pathMatch = text.match(/(\/[\w./@+-]{3,})/);
  if (pathMatch) return pathMatch[1];
  const portMatch = text.match(/\bport\s*(\d{2,5})\b/i) ?? text.match(/:(\d{2,5})\b/);
  if (portMatch) return portMatch[1];
  const repoMatch = text.match(/\b([\w-]+\/[\w.-]{2,})\b/);
  if (repoMatch) return repoMatch[1];
  return '';
}

/**
 * Persist one accepted candidate, applying dedupe / reinforce / promotion.
 * @returns {{action:'inserted'|'reinforced'|'rejected', id?:string, status?:string, reason?:string}}
 */
export function applyCandidate(db, candidate, ctx, { mergeThreshold = 0.82 } = {}) {
  const { machine_id, project } = ctx;
  if (!candidate.evidence?.length) {
    recordStage(db, { stage: 'rejected', signal: 'no_evidence' });
    return { action: 'rejected', reason: 'no_evidence' };
  }
  const dup = findNearDuplicate(db, candidate.content, {
    scope: candidate.scope,
    machine_id,
    project,
    threshold: mergeThreshold,
  });
  if (dup) {
    db.prepare(
      `UPDATE cognition SET confidence = MIN(1.0, ROUND(confidence + 0.05, 2)), revision = revision + 1,
         updated_at = ? WHERE id = ?`,
    ).run(Date.now(), dup.id);
    recordStage(db, { cognition_id: dup.id, stage: 'saved', signal: 'reinforced', value: dup.sim });
    return { action: 'reinforced', id: dup.id, reason: 'near_duplicate' };
  }

  const sourceEpisode = ctx.episode_id
    ? db.prepare('SELECT started_at, ended_at FROM episode WHERE episode_id = ?').get(ctx.episode_id)
    : null;
  const verifiedEvidence = (candidate.kind === 'env_fact' || candidate.kind === 'procedure')
    ? verifiedByLaterEpisode(db, candidate, {
      machine_id, project,
      after: sourceEpisode?.ended_at ?? sourceEpisode?.started_at ?? 0,
      excludeEpisode: ctx.episode_id ?? null,
    })
    : 0;
  // 2026-12-07 修 P1-2：用统一解析器算 distinctSessions。
  // 旧写法 `String(r).split(':')[0]` 对没有冒号的 `sessionId#tNN` ref 返回
  // 整个字符串（含 #tNN）→ 每个 turn 算一个独立 session → 同一 session 的
  // 5 个 turn 就能通过"跨 2 个 session"的 insight 闸门。
  const evidenceSessions = [...new Set(
    (candidate.evidence ?? []).map((r) => parseEvidenceRef(r).sessionId).filter(Boolean),
  )];
  const distinctSessions = evidenceSessions.length;
  const distinctProjects = evidenceSessions.length
    ? db.prepare(
      `SELECT COUNT(DISTINCT project) AS c FROM episode
        WHERE session_id IN (${evidenceSessions.map(() => '?').join(',')})`,
    ).get(...evidenceSessions).c
    : 0;
  const decision = initialStatus(candidate, { verifiedEvidence, distinctSessions, distinctProjects });

  const id = cognitionId({
    kind: candidate.kind,
    scope: candidate.scope,
    machine_id: candidate.scope === 'user' ? '' : machine_id,
    project: candidate.scope === 'project' ? project ?? '' : '',
    content: candidate.content,
  });
  const exists = db.prepare('SELECT id FROM cognition WHERE id = ?').get(id);
  if (exists) {
    recordStage(db, { cognition_id: id, stage: 'saved', signal: 'exact_duplicate' });
    return { action: 'reinforced', id, reason: 'exact_duplicate' };
  }

  // Boundary and counterexample are part of the claim (review 2026-12-03-2 §1): a
  // generalisation without "where it stops" and "what I looked for that could break
  // it" is advice. Stored with the row so a later reader can judge it.
  const counterexamples = [
    candidate.counterexample ? `counterexample: ${candidate.counterexample}` : '',
    candidate.boundary ? `boundary: ${candidate.boundary}` : '',
  ].filter(Boolean).join('; ');

  insertCognition(db, {
    id,
    kind: candidate.kind,
    scope: candidate.scope,
    machine_id: candidate.scope === 'user' ? null : machine_id,
    project: candidate.scope === 'project' ? project ?? null : null,
    content: candidate.content,
    evidence_refs: JSON.stringify(candidate.evidence),
    counterexamples: counterexamples || null,
    status: decision.status,
    confidence: candidate.confidence,
    // 第 0 步：来源维度。归纳来的照旧；类比来的必须显式标注，
    // 否则召回时无法区分"我们经验里长出来的"和"从别处借来的结构"。
    origin: candidate.origin ?? 'induction',
  });
  recordStage(db, {
    episode_id: ctx.episode_id ?? null,
    cognition_id: id,
    stage: 'saved',
    signal: decision.reason,
    value: candidate.confidence,
  });

  // 2026-12-07 第 1 步：**张力由归纳过程顺带产出**。
  //
  // 设计取舍（用户提问"张力由谁建立"时的答复）：不另开一个"找矛盾"的任务，
  // 而是**在归纳时如果发现两条认知对不上，就把它报告出来，而不是抹平**。
  //
  // 这里是**措辞层**的启发式候选（确定性、可复算）；模型报告的显式矛盾
  // 走 recordExplicitTension（带 basis 与说明）。
  //
  // 失败不能影响主流程——张力是增强，不是前提。
  try {
    const candidates = unifiedTensionCandidates(db, candidate.content, {
      scope: candidate.scope,
      machine_id,
      project: project ?? '',
      limit: 3,
    });
    for (const c of candidates) {
      recordHeuristicTension(db, {
        src_id: id, dst_id: c.id, conflict: c.conflict,
        basis: JSON.stringify(candidate.evidence ?? []),
      });
    }
    if (candidates.length) {
      recordStage(db, {
        cognition_id: id, stage: 'saved', signal: 'tension_candidates',
        value: candidates.length,
      });
    }
  } catch {
    /* 张力检测失败不影响认知入库 */
  }
  return { action: 'inserted', id, status: decision.status, reason: decision.reason };
}

/**
 * Re-evaluate stored candidates against LATER episodes.
 *
 * Without this pass a fact discovered last night would stay a candidate forever:
 * the gate runs at insert time, and at insert time the confirming episode has not
 * happened yet. Promotion must therefore be a periodic, deterministic re-check —
 * never a second model opinion (that would just re-ask the same question).
 *
 * @returns {{promoted:number, checked:number, details:object[]}}
 */
/**
 * Parse an evidence reference into its parts.
 *
 * Two incompatible formats exist in the wild:
 *   - `sessionId:seq`   — 158 refs, produced by the observer (point at an event seq)
 *   - `sessionId#tNN`   — 25 refs, produced by the researcher loop (point at an episode)
 *
 * 2026-12-07 修 P1-2：旧代码用 `String(r).split(':')[0]` 取 session id。
 * 对 `sessionId#tNN` 这种**没有冒号**的 ref，split 返回**整个字符串**
 * （含 `#tNN`）→ 每个 turn 算一个独立 session → 用同一 session 的 5 个 turn
 * 就能通过"跨 2 个 session"的 insight 闸门（实测 cog_e52a9be523a4：
 * distinctSessions 从真实的 1 被算成 5）。
 *
 * 现在统一走这个解析器：`#` 优先，其次最后一个 `:`。
 *
 * @param {unknown} ref
 * @returns {{sessionId: string, seq: number|null, episodeId: string|null}}
 */
export function parseEvidenceRef(ref) {
  const text = String(ref ?? '').trim();
  if (!text) return { sessionId: '', seq: null, episodeId: null };
  const hashAt = text.indexOf('#');
  if (hashAt > 0) {
    const sessionId = text.slice(0, hashAt);
    const turn = text.slice(hashAt + 1).replace(/^t/i, '');
    const n = Number.parseInt(turn, 10);
    return {
      sessionId,
      seq: Number.isFinite(n) ? n : null,
      episodeId: `${sessionId}#t${turn}`,
    };
  }
  const colonAt = text.lastIndexOf(':');
  if (colonAt > 0) {
    const sessionId = text.slice(0, colonAt);
    const n = Number.parseInt(text.slice(colonAt + 1), 10);
    return {
      sessionId,
      seq: Number.isFinite(n) ? n : null,
      episodeId: null,
    };
  }
  return { sessionId: text, seq: null, episodeId: null };
}

/**
 * Find the episode a cognition's first evidence ref points at.
 *
 * 2026-12-07 修 P1-1（旧实现恒返回 null → 自证）：
 * 旧代码 `String(evidence[0]).replace(/:\d+$/, '')` 把 `sessionId:seq` 去掉
 * `:seq` 得到 `sessionId`，然后 `WHERE episode_id = sessionId` 去查——
 * 但 episode_id 实际是 `sessionId#tN`，**永远查不到** → `after = 0` →
 * `verifiedByLaterEpisode` 的 `started_at > 0` 条件恒真 → 候选**自己的源
 * episode** 就被当成"后续独立验证"。
 *
 * 实测：12-04 晋升的 4 条 env_fact，正确的 after 约束下有 2 条
 * verified 从 15 掉到 1 —— 本不该激活。
 *
 * 现在：按 ref 的真实格式定位 episode
 *   - `sessionId#tN` → 直接按 episode_id 查
 *   - `sessionId:seq` → 按 session_id 查该 session 里**包含该 seq** 的 episode
 *     （episode 的 evidence_refs 里带 seq）
 *
 * @returns {object|null} episode row
 */
export function findSourceEpisode(db, evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return null;
  const first = parseEvidenceRef(evidence[0]);
  if (!first.sessionId) return null;
  if (first.episodeId) {
    const direct = db.prepare('SELECT * FROM episode WHERE episode_id = ?').get(first.episodeId);
    if (direct) return direct;
  }
  // `sessionId:seq` → 找该 session 里引用了这个 seq 的 episode
  if (first.seq !== null) {
    const like = db.prepare(
      `SELECT * FROM episode WHERE session_id = ? AND evidence_refs LIKE ?
        ORDER BY started_at ASC LIMIT 1`,
    ).get(first.sessionId, `%${first.seq}%`);
    if (like) return like;
  }
  // 兜底：该 session 最早的那个 episode
  const fallback = db.prepare(
    'SELECT * FROM episode WHERE session_id = ? ORDER BY started_at ASC LIMIT 1',
  ).get(first.sessionId);
  return fallback ?? null;
}

/**
 * @param {unknown} candidate
 * @returns {{promoted:number, checked:number, details:object[]}}
 */
export function reevaluateCandidates(db, { limit = 100 } = {}) {
  const rows = db
    .prepare("SELECT * FROM cognition WHERE status = 'candidate' ORDER BY created_at ASC LIMIT ?")
    .all(limit);
  const details = [];
  let promoted = 0;
  for (const row of rows) {
    let evidence = [];
    try { evidence = JSON.parse(row.evidence_refs ?? '[]'); } catch { evidence = []; }
    // 2026-12-07 修 P1-1：用能真正定位到 episode 的解析器，
    // 否则 after 恒为 0 → 候选自己验证自己（自证）。
    const sourceEpisode = findSourceEpisode(db, evidence);
    const after = sourceEpisode?.ended_at ?? sourceEpisode?.started_at ?? 0;
    const verified = verifiedByLaterEpisode(db, { content: row.content }, {
      machine_id: row.machine_id,
      project: row.project,
      after,
      excludeEpisode: sourceEpisode?.episode_id ?? null,
    });
    // 2026-12-07 修 P1-2：用统一解析器算 distinctSessions。
    const evidenceSessions = [...new Set(
      (evidence ?? []).map((r) => parseEvidenceRef(r).sessionId).filter(Boolean),
    )];
    const distinctSessions = evidenceSessions.length;
    const decision = initialStatus(
      { kind: row.kind, scope: row.scope, confidence: row.confidence, evidence },
      { verifiedEvidence: verified, distinctSessions },
    );
    if (decision.status === 'active') {
      db.prepare("UPDATE cognition SET status='active', confidence=MIN(1.0, confidence + 0.05), updated_at=? WHERE id=?")
        .run(Date.now(), row.id);
      recordStage(db, { cognition_id: row.id, stage: 'improved', signal: decision.reason, value: verified });
      promoted += 1;
      details.push({ id: row.id, reason: decision.reason, verified });
    }
  }
  return { promoted, checked: rows.length, details };
}

/**
 * 容量治理 —— 按**认知生命周期**决定，而不是"按 confidence 排序退役"。
 *
 * ## 用户的要求（2026-12-10）
 *
 * > 「长期则应当将低频冷却与认知失效区分开：
 * > 长期未使用 → 降低活跃度 / 内容重复 → 合并、归纳 / 认识过时 → 标记失效 /
 * > 被新证据否定 → 修订或退役 / 当前不相关 → 退出工作记忆。
 * > **不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回。**」
 *
 * ## 关键设计：五种情况里**只有两种该动库**
 *
 * | 情况        | 正确处理    | 动 status？ |
 * |------------|-----------|------------|
 * | 长期未使用   | 降低活跃度   | ✘ |
 * | 内容重复     | 合并、归纳   | ✘（合并路径）|
 * | 认识过时     | 标记失效     | ✔ |
 * | 被新证据否定 | 修订或退役   | ✔ |
 * | 当前不相关   | 退出工作记忆 | ✘ |
 *
 * ⇒ 容量压力下，**先降活跃度（cooling），实在不行才退役**，
 *   而且退役时优先退役**已判定失效的**（stale / superseded），
 *   **不是**按 confidence 排序把仍然成立的认知清掉。
 *
 * ## 与旧版的差别
 *
 * 旧版（2026-12-10 之前）：`ORDER BY confidence ASC, last_recalled_at ASC`
 * ⇒ **仍然成立但 confidence 低的认知被优先退役**。
 * 那正是用户说的"仅仅因为容量不足，就让仍然成立的认知变得无法正常召回"。
 *
 * 新版：
 *   1. **cooling** —— 长期未使用 ⇒ 标 lifecycle='cooling'，
 *      **不改 status**（仍可被召回），但它会因 idle 落到 cold 层。
 *   2. **stale / superseded** —— 已判定失效 ⇒ 优先退役。
 *   3. 仍超预算 ⇒ 退役**非抽象**里最不活跃的（而不是 confidence 最低的）。
 *   4. 抽象 kind 仍然受保护（最后手段才动，且记录原因）。
 *
 * @param {object} db
 * @param {object} opts
 * @param {number} opts.maxRecords
 * @param {number} opts.maxChars
 * @param {number} [opts.retireIdleDays=30] - 多久没用算"冷却"
 * @param {boolean} [opts.protectAbstract=true]
 * @returns {{retired:number, cooled:number, overBy:number, protectedSkipped:number}}
 */
export function enforceCapacity(db, {
  maxRecords, maxChars, retireIdleDays = 30, protectAbstract = true, cooldownDays = null,
}) {
  const now = Date.now();
  const idleCutoff = now - retireIdleDays * 86_400_000;
  // 冷却的门槛比退役宽松：60 天没用 ⇒ 冷却（但没失效）。
  const coolCutoff = now - (cooldownDays ?? Math.max(retireIdleDays * 2, 60)) * 86_400_000;
  let retired = 0;
  let cooled = 0;
  let protectedSkipped = 0;

  // ⚠️ 2026-12-10：**迁移来的认知不该自动享受抽象保护**。
  //
  // evolve 的 decision / todo / preference / note 被映射成 `insight`
  // （体系 A 里 insight 属 ABSTRACT_KINDS ⇒ 受容量保护）。但它们**不是**
  // "重新推导代价高的抽象" —— 一条项目决策的重新推导代价很低。
  //
  // ⇒ 判据：**看它是不是原生抽象**，而不是映射后的 kind。
  //   原生抽象（出生就是 insight/methodology/framework）⇒ 保护。
  //   迁移来的（evidence_refs 里有 `evolve:` 标记）⇒ 按**原始 evolve 类型**判：
  //     lesson / fact        ⇒ 算抽象（教训和事实值得留）
  //     decision/todo/preference/note ⇒ **不保护**（具体的判断与事项）
  const isAbstract = (kind, row) => {
    if (!protectAbstract) return false;
    const refs = String(row?.evidence_refs ?? '');
    if (refs.includes('evolve:')) {
      if (/evolve:(decision|todo|preference|note)\b/.test(refs)) return false;
      if (/evolve:(lesson|fact)\b/.test(refs)) return true;
      return true;  // 没标出原始类型（老数据）⇒ 保守
    }
    return ABSTRACT_KINDS.has(kind);
  };
  // 终态 lifecycle（已判定失效）—— 与 learner/lifecycle.mjs 的 TERMINAL_LIFECYCLES 一致。
  const TERMINAL = ['stale', 'superseded'];

  // ── 第 1 步：判定生命周期（**不改 status**）────────────────────
  //
  // 「长期未使用」⇒ cooling。这是**降活跃度**，不是失效。
  //
  // ⚠️ 关键：cooling 的行**仍然 active**，仍可被召回 ——
  //   它只是因为 idle 而落到 cold 层，需要更多相关性才能被选中。
  //   这正是"降低活跃度"而不是"无法召回"。
  const cooling = db
    .prepare(
      `SELECT id, kind FROM cognition WHERE status = 'active'
        AND (lifecycle IS NULL OR lifecycle NOT IN ('stale', 'superseded'))
        AND COALESCE(last_used_at, last_recalled_at, last_injected_at, updated_at) < ?`,
    )
    .all(coolCutoff);
  for (const row of cooling) {
    db.prepare(
      `UPDATE cognition SET lifecycle='cooling',
         lifecycle_reason=COALESCE(lifecycle_reason, ?), updated_at=? WHERE id=?`,
    ).run(`idle>${Math.round((now - coolCutoff) / 86_400_000)}d`, now, row.id);
    cooled += 1;
  }

  // ── 第 1.5 步：容量压力下，**先把最不活跃的降级为 cooling** ─────
  //
  // ⚠️ 这是用户那句话的直接落点：
  //   「不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回。」
  //
  // 降活跃度**不释放任何空间**（行还在库里，还在字符预算里）——
  // 但它**改变了召回时的优先级**：cooling 的行在分层上落到 cold，
  // 需要更多相关性才能被选中。
  //
  // ⇒ 所以"降活跃度"**不能**替代退役来满足容量上限。
  //   真正的容量治理只能是：**要么放宽上限，要么退役**。
  //
  // ⇒ 这里的做法是：**先把该冷却的都标上 cooling（这样"降活跃度"这个
  //   状态被真实记录、可观测）**，然后退役时**优先退役已判定失效的**，
  //   剩下才动仍然成立但最不活跃的 —— 并**记下它是因为容量**。
  //
  // ⚠️ 重要：cooling 的行**不占额外空间**，所以这一步不会让
  //   "超出量"变小。它是**状态标记**，不是配额操作。
  const statsPre = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content)),0) AS chars FROM cognition WHERE status='active'")
    .get();
  const pressure = statsPre.n > maxRecords || statsPre.chars > maxChars;
  if (pressure) {
    // 容量紧张 ⇒ 把"还没被判定失效、但也不活跃"的都标成 cooling，
    // 让"降活跃度"这个中间状态真实存在（而不是直接跳到退役）。
    const toCool = db
      .prepare(
        `SELECT id FROM cognition WHERE status='active'
           AND COALESCE(lifecycle,'unknown') NOT IN ('stale','superseded','cooling')
           AND COALESCE(last_used_at, last_recalled_at, last_injected_at, updated_at, 0) < ?`,
      )
      .all(now - retireIdleDays * 86_400_000);
    for (const row of toCool) {
      db.prepare(
        "UPDATE cognition SET lifecycle='cooling', lifecycle_reason=?, updated_at=? WHERE id=?",
      ).run('capacity_pressure', now, row.id);
      cooled += 1;
    }
  }

  // ── 第 2 步：退役**已判定失效**的（stale / superseded）─────────
  //
  // 这两条是**已经有人下过结论**的（内容过时 / 被新证据否定），
  // 它们退役不违反"不要让仍然成立的认知无法召回"。
  const dead = db
    .prepare(
      `SELECT id, kind, lifecycle FROM cognition WHERE status = 'active'
        AND lifecycle IN ('stale', 'superseded')`,
    )
    .all();
  for (const row of dead) {
    db.prepare(
      "UPDATE cognition SET status='retired', retired_reason=?, updated_at=? WHERE id=?",
    ).run(`lifecycle:${row.lifecycle}`, now, row.id);
    retired += 1;
  }

  // ── 第 3 步：仍超预算 ⇒ 退役"非抽象里最不活跃的"────────────
  //
  // ⚠️ 不再按 confidence ASC 排序 —— 那是"把仍然成立的认知清掉"的原因。
  //   改成按**最近使用时间**（越久没用越先退），因为：
  //   - confidence 低但**刚用过**的认知是活的（confidence 只是置信度，不是价值）；
  //   - 长期没用且没被判定失效的，是最该"先让位"的。
  const stats = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content)),0) AS chars FROM cognition WHERE status='active'")
    .get();
  let { n, chars } = stats;
  if (n <= maxRecords && chars <= maxChars) {
    return { retired, cooled, overBy: 0, protectedSkipped };
  }

  const victims = db
    .prepare(
      `SELECT id, kind, LENGTH(content) AS chars, lifecycle, evidence_refs FROM cognition WHERE status='active'
        ORDER BY COALESCE(last_used_at, last_recalled_at, last_injected_at, updated_at, 0) ASC,
                 CASE lifecycle WHEN 'cooling' THEN 0 WHEN 'duplicate' THEN 1 ELSE 2 END ASC,
                 created_at ASC`,
    )
    .all();

  // Phase 1: non-abstract rows only.
  for (const v of victims) {
    if (n <= maxRecords && chars <= maxChars) break;
    if (isAbstract(v.kind, v)) { protectedSkipped += 1; continue; }
    // ⚠️ 退役原因要**区分两种**：
    //   - 'capacity'         —— 仍然成立，只是**因为容量不足**让位
    //   - 'capacity_invalid' —— 已判定失效（过时/被否定），容量只是顺带
    //
    // 用户的要求：「不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回。」
    // ⇒ 两种原因必须可分辨，否则事后无法判断"这条是不是白丢了"。
    const reason = TERMINAL.includes(v.lifecycle)
      ? 'capacity_invalid'
      : 'capacity';
    db.prepare(
      "UPDATE cognition SET status='retired', retired_reason=?, updated_at=? WHERE id=?",
    ).run(reason, now, v.id);
    n -= 1;
    chars -= v.chars;
    retired += 1;
  }

  // Phase 2 (last resort): still over budget with nothing else left. Abstract
  // rows go only now, and their reason says so.
  if (n > maxRecords || chars > maxChars) {
    for (const v of victims) {
      if (n <= maxRecords && chars <= maxChars) break;
      if (!isAbstract(v.kind, v)) continue;
      const still = db.prepare("SELECT status FROM cognition WHERE id=?").get(v.id);
      if (!still || still.status !== 'active') continue;
      db.prepare("UPDATE cognition SET status='retired', retired_reason='capacity_abstract_last_resort', updated_at=? WHERE id=?")
        .run(now, v.id);
      n -= 1;
      chars -= v.chars;
      retired += 1;
    }
  }
  return { retired, cooled, overBy: Math.max(0, chars - maxChars), protectedSkipped };
}
/**
 * Consolidate near-duplicate experience.
 *
 * Measured problem (2026-12-03): 芒种 produced eight restatements of "随堂测验题生成流程"
 * because each session re-derived the same procedure with slightly different details.
 * A store of restatements is not "summarised experience" — it is the same lesson
 * eight times, and it crowds the budget that real variety needs.
 *
 * Deterministic and conservative: same machine + project + kind, Jaccard above the
 * threshold, keep the richest row (most evidence, then longest body), merge evidence
 * into it, retire the rest with a reason. No model, fully repeatable.
 */
export function consolidateCognition(db, { threshold = 0.6, kinds = null, dryRun = false } = {}) {
  const rows = db.prepare(
    `SELECT id, kind, scope, project, machine_id, content, evidence_refs, confidence, status
       FROM cognition WHERE status IN ('active','candidate')
      ${kinds ? `AND kind IN (${kinds.map(() => '?').join(',')})` : ''}
      ORDER BY kind, project, confidence DESC`,
  ).all(...(kinds ?? []));

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.machine_id}|${r.project ?? ''}|${r.kind}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const retired = [];
  const merged = [];
  for (const group of groups.values()) {
    const kept = [];
    for (const row of group) {
      const tokens = new Set(tokenizeBigram(row.content));
      let target = null;
      let best = 0;
      for (const k of kept) {
        const sim = jaccard(tokens, new Set(tokenizeBigram(k.row.content)));
        if (sim >= threshold && sim > best) { best = sim; target = k; }
      }
      if (target) { target.dupes.push({ row, sim: best }); continue; }
      kept.push({ row, dupes: [] });
    }
    for (const k of kept) {
      if (k.dupes.length === 0) continue;
      const evidence = new Set();
      for (const src of [k.row, ...k.dupes.map((d) => d.row)]) {
        try { for (const e of JSON.parse(src.evidence_refs ?? '[]')) evidence.add(typeof e === 'string' ? e : `${e?.session_id}:${e?.seq}`); } catch { /* ignore */ }
      }
      merged.push({ keep: k.row.id, dropped: k.dupes.map((d) => d.row.id), evidence: evidence.size });
      if (dryRun) continue;
      db.prepare('UPDATE cognition SET evidence_refs = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify([...evidence]), Date.now(), k.row.id);
      for (const d of k.dupes) {
        db.prepare("UPDATE cognition SET status = 'retired', retired_reason = ?, updated_at = ? WHERE id = ?")
          .run(`near_duplicate_of:${k.row.id}`, Date.now(), d.row.id);
        retired.push(d.row.id);
        recordStage(db, { cognition_id: d.row.id, stage: 'consolidated', signal: 'near_duplicate', value: d.sim });
      }
    }
  }
  return { merged: merged.length, retired: retired.length, detail: merged };
}
