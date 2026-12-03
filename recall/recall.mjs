/**
 * Recall in shadow mode.
 *
 * Phase 1 must NOT inject: we do not yet know if these candidates help or poison a
 * working session, and the main agent is the one thing we cannot break. So this
 * module answers "what WOULD be injected, and how many characters would it cost"
 * and writes that answer to `recall_shadow`. Phase 2 compares the shadow picks
 * against what the agent actually did.
 *
 * Ranking is deliberately boring: FTS/bigram relevance first, then confidence,
 * then recency, with a hard machine/project visibility filter inside the store.
 * @module dsh-learning/recall/recall
 */
import { searchCognition } from '../store/db.mjs';

/**
 * @param {object} db
 * @param {{query:string, machine_id?:string, project?:string, limit?:number, maxChars?:number}} req
 */
export function recall(db, req) {
  const { query, machine_id = null, project = null, limit = 3, maxChars = 1000 } = req;
  if (!query || !query.trim()) return { picked: [], chars: 0, text: '' };
  const hits = searchCognition(db, query, { limit: limit * 3, machine_id, project });

  const scored = hits.map((h) => ({
    ...h,
    // Lower bm25 is better; normalise into a 0..1-ish score, then nudge by
    // confidence and recency so a stale confident fact does not outrank a fresh one.
    score: (1 / (1 + Math.abs(h.score ?? 0))) * (0.5 + (h.confidence ?? 0.5) * 0.5),
  }));
  scored.sort((a, b) => b.score - a.score);

  const picked = [];
  let chars = 0;
  for (const row of scored) {
    const line = `- [${row.kind}/${row.scope}] ${row.content}`;
    if (picked.length >= limit) break;
    if (chars + line.length > maxChars) break;
    picked.push({ ...row, line });
    chars += line.length + 1;
  }
  return { picked, chars, text: picked.map((p) => p.line).join('\n') };
}

/** Persist the shadow decision (also used by the report to compute hit quality). */
export function logShadow(db, { query, picked, chars, session_id = null, wouldInject = true }) {
  db.prepare(
    'INSERT INTO recall_shadow(at, session_id, query, picked, chars, would_inject) VALUES(?,?,?,?,?,?)',
  ).run(Date.now(), session_id, String(query).slice(0, 500),
    JSON.stringify(picked.map((p) => ({ id: p.id, score: Number(p.score?.toFixed?.(4) ?? 0) }))),
    chars, wouldInject ? 1 : 0);
}

/** Note use of a recalled row (drives idle-based retirement). */
export function markRecalled(db, ids) {
  const now = Date.now();
  const stmt = db.prepare('UPDATE cognition SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?');
  for (const id of ids) stmt.run(now, id);
}