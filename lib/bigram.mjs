/**
 * Bigram tokenizer + FTS term encoding.
 *
 * Ported from `dsh-evolve/lib/search.js` (tokenizeBigram) and `lib/fts.js`
 * (encodeToken). Rationale for the port rather than a fresh implementation:
 *
 *   - The harness' own session search uses SQLite `unicode61`, which cannot split
 *     CJK: "做课件视频" is ONE token, so a 2-char query like "课件" never matches.
 *     Bigrams fix Chinese recall; ASCII word runs keep code/paths searchable.
 *   - FTS5's unicode61 folds/cases and may re-split non-ASCII, so every non-ASCII
 *     token is hex-encoded as `z<codepoints>` and becomes one atomic term.
 *
 * Both functions are pure and dependency-free, which is what makes them testable.
 * @module dsh-learning/lib/bigram
 */

const CJK_CLASS = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
const CJK_RUN_RE = new RegExp(`[${CJK_CLASS}]+`, 'g');
const ASCII_RUN_RE = /[a-z0-9_]+/g;

/**
 * Tokens for indexing/searching: ASCII word runs + sliding CJK bigrams
 * (a single-char CJK run contributes that char).
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeBigram(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = [];
  for (const match of lower.match(ASCII_RUN_RE) ?? []) tokens.push(match);
  for (const run of lower.match(CJK_RUN_RE) ?? []) {
    if (run.length === 1) tokens.push(run);
    else for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

/**
 * Encode one token so unicode61 cannot split or fold it.
 * ASCII stays literal; anything else becomes `z<hex codepoints>`.
 * @param {string} token
 */
export function encodeToken(token) {
  if (/^[a-z0-9]+$/.test(token)) return token;
  let out = 'z';
  for (const ch of token) out += ch.codePointAt(0).toString(16);
  return out;
}

/** Space-joined encoded tokens for an FTS column. */
export function encodeText(...parts) {
  const blob = parts.filter(Boolean).join(' ');
  return tokenizeBigram(blob).map(encodeToken).join(' ');
}

/** FTS5 MATCH expression: OR of quoted encoded terms ('' when no tokens). */
export function encodeQuery(text) {
  const terms = [...new Set(tokenizeBigram(text).map(encodeToken))];
  if (terms.length === 0) return '';
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/** Jaccard similarity over token sets — the deterministic dedupe signal. */
export function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** Convenience: similarity of two free-text strings. */
export function textSimilarity(a, b) {
  return jaccard(new Set(tokenizeBigram(a)), new Set(tokenizeBigram(b)));
}