/**
 * Strict parsers for model output.
 *
 * A weak model WILL emit malformed lines. The contract here is: a bad line is
 * dropped individually, never allowed to poison the batch and never "repaired"
 * into something the model did not say (same rule Hindsight uses: a reply in an
 * invented shape is not fixed by keeping the parts that happen to fit).
 * @module dsh-learning/learner/parse
 */

export const KINDS = new Set(['env_fact', 'procedure', 'preference', 'lesson', 'hypothesis']);
export const SCOPES = new Set(['machine', 'project', 'user']);
export const OPS = new Set(['ADD', 'EDIT', 'MERGE', 'RETIRE']);

const EVIDENCE_RE = /^[\w:./@-]+:\d+$/;

function splitLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Accept only refs shaped `sessionId:seq`. */
export function parseEvidence(raw) {
  const parts = String(raw ?? '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const good = [];
  const bad = [];
  for (const p of parts) {
    if (EVIDENCE_RE.test(p)) good.push(p);
    else bad.push(p);
  }
  return { refs: good, dropped: bad };
}

/**
 * Parse observer output.
 * @returns {{candidates: object[], none: boolean, rejected: object[]}}
 */
export function parseObserver(text, { maxContentChars = 400 } = {}) {
  const lines = splitLines(text);
  if (lines.length === 1 && /^NONE\b/i.test(lines[0])) return { candidates: [], none: true, rejected: [] };
  const candidates = [];
  const rejected = [];
  for (const line of lines) {
    if (/^NONE$/i.test(line)) continue;
    const parts = line.split('|').map((s) => s.trim());
    if (parts.length < 6 || parts[0].toUpperCase() !== 'CAND') {
      rejected.push({ line, reason: 'not_a_cand_line' });
      continue;
    }
    const [, kind, scope, confidenceRaw, content, evidenceRaw] = parts;
    if (!KINDS.has(kind)) { rejected.push({ line, reason: `bad_kind:${kind}` }); continue; }
    if (!SCOPES.has(scope)) { rejected.push({ line, reason: `bad_scope:${scope}` }); continue; }
    const confidence = Number.parseFloat(confidenceRaw);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      rejected.push({ line, reason: 'bad_confidence' });
      continue;
    }
    const body = content.replace(/\s+/g, ' ').trim();
    // 6 chars: a short but concrete Chinese fact ("端口 2333 监听") is legitimate;
    // anything shorter is a fragment or a label.
    if (body.length < 6) { rejected.push({ line, reason: 'content_too_short' }); continue; }
    const { refs, dropped } = parseEvidence(evidenceRaw);
    if (refs.length === 0) { rejected.push({ line, reason: 'no_evidence', dropped }); continue; }
    candidates.push({
      kind,
      scope,
      confidence,
      content: body.length > maxContentChars ? `${body.slice(0, maxContentChars - 1)}…` : body,
      evidence: refs,
    });
  }
  return { candidates, none: candidates.length === 0, rejected };
}

/**
 * Parse reflector ops. Unknown verbs and malformed rows are dropped with a reason.
 * @returns {{ops: object[], rejected: object[]}}
 */
export function parseReflector(text, { maxContentChars = 400 } = {}) {
  const ops = [];
  const rejected = [];
  for (const line of splitLines(text)) {
    if (/^NONE$/i.test(line)) continue;
    const parts = line.split('|').map((s) => s.trim());
    const verb = (parts[0] ?? '').toUpperCase();
    if (!OPS.has(verb)) { rejected.push({ line, reason: 'unknown_verb' }); continue; }
    if (verb === 'ADD') {
      const [, kind, scope, confRaw, content, evidenceRaw] = parts;
      if (!KINDS.has(kind) || !SCOPES.has(scope)) { rejected.push({ line, reason: 'bad_enum' }); continue; }
      const confidence = Number.parseFloat(confRaw);
      const { refs } = parseEvidence(evidenceRaw);
      if (!Number.isFinite(confidence) || refs.length === 0) { rejected.push({ line, reason: 'bad_add' }); continue; }
      ops.push({ verb, kind, scope, confidence, content: clip(content, maxContentChars), evidence: refs });
    } else if (verb === 'EDIT') {
      const [, id, content, evidenceRaw] = parts;
      const { refs } = parseEvidence(evidenceRaw);
      if (!id || !content || refs.length === 0) { rejected.push({ line, reason: 'bad_edit' }); continue; }
      ops.push({ verb, id, content: clip(content, maxContentChars), evidence: refs });
    } else if (verb === 'MERGE') {
      const [, keep, drop, content] = parts;
      if (!keep || !drop || keep === drop) { rejected.push({ line, reason: 'bad_merge' }); continue; }
      ops.push({ verb, keep, drop, content: content ? clip(content, maxContentChars) : '' });
    } else if (verb === 'RETIRE') {
      const [, id, reason] = parts;
      if (!id) { rejected.push({ line, reason: 'bad_retire' }); continue; }
      ops.push({ verb, id, reason: reason ?? '' });
    }
  }
  return { ops, rejected };
}

function clip(s, max) {
  const t = String(s ?? '').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}