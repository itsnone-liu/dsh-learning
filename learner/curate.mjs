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
  const evidenceSessions = [...new Set((candidate.evidence ?? []).map((r) => String(r).split(':')[0]))];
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
  });
  recordStage(db, {
    episode_id: ctx.episode_id ?? null,
    cognition_id: id,
    stage: 'saved',
    signal: decision.reason,
    value: candidate.confidence,
  });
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
export function reevaluateCandidates(db, { limit = 100 } = {}) {
  const rows = db
    .prepare("SELECT * FROM cognition WHERE status = 'candidate' ORDER BY created_at ASC LIMIT ?")
    .all(limit);
  const details = [];
  let promoted = 0;
  for (const row of rows) {
    let evidence = [];
    try { evidence = JSON.parse(row.evidence_refs ?? '[]'); } catch { evidence = []; }
    const sourceEpisode = evidence.length
      ? db.prepare('SELECT * FROM episode WHERE episode_id = ?').get(String(evidence[0]).replace(/:\d+$/, ''))
      : null;
    const after = sourceEpisode?.ended_at ?? sourceEpisode?.started_at ?? 0;
    const verified = verifiedByLaterEpisode(db, { content: row.content }, {
      machine_id: row.machine_id,
      project: row.project,
      after,
      excludeEpisode: sourceEpisode?.episode_id ?? null,
    });
    const distinctSessions = new Set(evidence.map((r) => String(r).split(':')[0])).size;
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
 * Capacity governance. Active rows are capped by count AND chars; the lowest value
 * rows are retired (never deleted) so the decision stays auditable and reversible.
 * Order of sacrifice: idle first, then low confidence, then oldest.
 */
export function enforceCapacity(db, { maxRecords, maxChars, retireIdleDays = 30 }) {
  const now = Date.now();
  const idleCutoff = now - retireIdleDays * 86_400_000;
  let retired = 0;

  const idle = db
    .prepare(
      `SELECT id FROM cognition WHERE status = 'active'
        AND COALESCE(last_recalled_at, updated_at) < ? AND confidence < 0.8`,
    )
    .all(idleCutoff);
  for (const row of idle) {
    db.prepare("UPDATE cognition SET status='retired', retired_reason='idle', updated_at=? WHERE id=?")
      .run(now, row.id);
    retired += 1;
  }

  const stats = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content)),0) AS chars FROM cognition WHERE status='active'")
    .get();
  let { n, chars } = stats;
  if (n <= maxRecords && chars <= maxChars) return { retired, overBy: 0 };

  const victims = db
    .prepare(
      `SELECT id, LENGTH(content) AS chars FROM cognition WHERE status='active'
        ORDER BY confidence ASC, COALESCE(last_recalled_at, 0) ASC, created_at ASC`,
    )
    .all();
  for (const v of victims) {
    if (n <= maxRecords && chars <= maxChars) break;
    db.prepare("UPDATE cognition SET status='retired', retired_reason='capacity', updated_at=? WHERE id=?")
      .run(now, v.id);
    n -= 1;
    chars -= v.chars;
    retired += 1;
  }
  return { retired, overBy: Math.max(0, chars - maxChars) };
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
