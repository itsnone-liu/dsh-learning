/**
 * Session units: turn a pile of episodes into the largest unit the model can
 * actually read (docs/08 §2).
 *
 * Pure functions only — no model, no DB. The whole point of this module is that
 * the *shape* of what the model sees is deterministic and auditable: given the
 * same episodes and the same budget it renders the same chunks, every night.
 * The model decides what matters inside a chunk; this module decides what fits.
 * @module dsh-learning/learner/sessionize
 */

const clip = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * One episode, compacted for batching.
 *
 * Measured shape of a real episode (2026-12-03): 3,410 chars average, of which
 * 2,720 are tool attempts. Six attempts at 180 chars keeps the signal (what was
 * tried, did it fail) and drops the bulk (long command bodies, file dumps).
 */
export function renderEpisodeCompact(ep, {
  objectiveChars = 220, attemptCount = 6, attemptChars = 180, resultChars = 220,
} = {}) {
  let attempts = [];
  try {
    attempts = JSON.parse(ep.attempts ?? '[]');
  } catch {
    attempts = [];
  }
  // Keep the first two and the last few: beginnings frame the intent, the tail
  // holds how it actually ended (that is where the failure usually is).
  const picked = attempts.length <= attemptCount
    ? attempts
    : [...attempts.slice(0, 2), ...attempts.slice(-(attemptCount - 2))];
  const lines = [
    `TURN ${ep.episode_id} [${ep.outcome}] ${ep.started_at ? new Date(ep.started_at).toISOString().slice(5, 16) : ''}`,
    `  asked: ${clip(ep.objective, objectiveChars)}`,
    ...picked.map((a) => `  ${a.isError ? 'FAIL' : 'ok  '} ${a.name}${a.seq ? `#${a.seq}` : ''} ${clip(a.args, attemptChars)}`),
    attempts.length > picked.length ? `  (${attempts.length - picked.length} attempts omitted)` : '',
    ep.result ? `  got: ${clip(ep.result, resultChars)}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/** Header that lets the model see the arc of a session rather than isolated turns. */
export function renderSessionHeader(session, episodes) {
  const outcomes = episodes.reduce((acc, e) => {
    acc[e.outcome ?? 'unknown'] = (acc[e.outcome ?? 'unknown'] ?? 0) + 1;
    return acc;
  }, {});
  const first = episodes[0]?.started_at;
  const last = episodes[episodes.length - 1]?.ended_at ?? episodes[episodes.length - 1]?.started_at;
  return [
    `SESSION ${session.session_id} project=${session.project}`,
    `turns=${episodes.length} outcomes=${JSON.stringify(outcomes)}`
      + (first ? ` span=${new Date(first).toISOString().slice(5, 16)}→${new Date(last ?? first).toISOString().slice(5, 16)}` : ''),
  ].join('\n');
}

/**
 * Greedy pack into chunks of at most `maxChars`, never splitting an episode.
 * An episode larger than the budget gets its own over-sized chunk rather than
 * being truncated silently — the caller sees it in `oversized`.
 */
export function packChunks(texts, { maxChars = 6000 } = {}) {
  const chunks = [];
  const oversized = [];
  let current = [];
  let size = 0;
  for (const [index, text] of texts.entries()) {
    const len = text.length + 1;
    if (len > maxChars) {
      oversized.push({ chars: text.length, index });
      if (current.length) { chunks.push(current.join('\n')); current = []; size = 0; }
      chunks.push(text);
      continue;
    }
    if (size + len > maxChars) {
      chunks.push(current.join('\n'));
      current = [text];
      size = len;
    } else {
      current.push(text);
      size += len;
    }
  }
  if (current.length) chunks.push(current.join('\n'));
  return { chunks, oversized };
}

/**
 * Decide how one session is fed to the model.
 * @returns {{mode:'direct'|'chunked', chunks:string[], chars:number, episodes:number, oversized:object[]}}
 */
export function planSessionUnit(session, episodes, {
  chunkChars = 6000, episodeChars = 1600,
} = {}) {
  const rendered = episodes.map((ep) => renderEpisodeCompact(ep, {
    objectiveChars: 220,
    attemptChars: 180,
    resultChars: 220,
  }));
  // Guard: a single monstrous episode must not blow the chunk budget.
  const bounded = rendered.map((t) => (t.length > episodeChars ? `${t.slice(0, episodeChars - 1)}…` : t));
  const { chunks, oversized } = packChunks(bounded, { maxChars: chunkChars });
  const total = chunks.reduce((n, c) => n + c.length, 0);
  return {
    mode: chunks.length === 1 ? 'direct' : 'chunked',
    chunks,
    chars: total,
    episodes: episodes.length,
    oversized,
  };
}

/**
 * Fold a list of notes down until it fits: deterministic grouping (by count and
 * char budget), model summarisation per group. Depth-capped so a pathological
 * session cannot recurse forever.
 */
export function groupNotes(notes, { maxChars = 6000, groupSize = 6 } = {}) {
  const groups = [];
  let current = [];
  let size = 0;
  for (const note of notes) {
    if (current.length >= groupSize || size + note.length > maxChars) {
      if (current.length) groups.push(current);
      current = [note];
      size = note.length;
      continue;
    }
    current.push(note);
    size += note.length;
  }
  if (current.length) groups.push(current);
  return groups;
}