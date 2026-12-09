/**
 * Progressive recall — the MODEL side of A1 (docs/14).
 *
 * ## The division of labour
 *
 * `recall/tiers.mjs` decides **where rows sit and how much budget each tier
 * gets**. That is mechanism.
 *
 * This module asks the model **which tier the current situation actually
 * needs**. That is judgement, and it is exactly the kind of decision the
 * principle says belongs to the model:
 *
 * > 程序负责记忆、组织、召回、证据和资源管理；模型负责理解、联想、抽象、判断和重构。
 *
 * ## Why the model should decide this
 *
 * The mechanical alternative — "always inject hot, fill the rest with warm" —
 * is wrong for the two situations that matter most:
 *
 *   - A **debugging** turn needs cold concrete facts (paths, error codes), not
 *     the stored abstractions. The abstractions were derived from those facts
 *     and are strictly less useful while you are still collecting them.
 *   - A **design/strategy** turn needs the abstractions. The concrete facts
 *     are already in the working set or trivially re-readable.
 *
 * No frequency signal distinguishes these two cases, because both happen on
 * fresh rows with recall_count 0. Only the model knows which kind of turn it
 * is looking at.
 *
 * ## Contract
 *
 * The model may ONLY pick a tier and a budget. It may not:
 *   - name a specific cognition row to inject (that would be it doing recall)
 *   - mark a row as protected/archived (that is `learner/`'s job, and it must
 *     go through the evidence gate)
 *
 * So a model that goes wrong here can waste a budget slot. It cannot fabricate
 * a memory.
 *
 * @module dsh-learning/recall/progressive
 */
import { complete } from '../learner/llm.mjs';
import { TIERS } from './tiers.mjs';

export const PROGRESSIVE_SYSTEM = [
  'You decide how much memory to pull in for ONE incoming request.',
  '',
  'The memory store is tiered:',
  '  hot    — recently and repeatedly recalled concrete facts',
  '  warm   — healthy but less-used concrete facts',
  '  cold   — rarely recalled concrete facts (paths, error codes, one-off details)',
  '  archive— generalisations: insights, methodologies, frameworks',
  '',
  'RULES',
  '1. Pick the tier that matches what the request NEEDS, not what sounds impressive.',
  '   - A debugging / debugging-adjacent request (locating a file, fixing an error,',
  '     checking a path, reproducing a failure) needs COLD concrete facts. The',
  '     abstractions were derived from those facts and do not help while you are',
  '     still collecting them.',
  '   - A design / strategy / "why" / "what should we do" request needs ARCHIVE.',
  '   - Ordinary work needs WARM.',
  '2. Never pick a tier to avoid answering. If a tier has nothing, say so by',
  '   lowering "tier" is NOT allowed — instead set "tier" to the best available',
  '   and rely on the program to fall back.',
  '3. "chars" is how many characters of memory the request deserves. A one-line',
  '   question deserves a small number. A broad design question deserves more.',
  '   Be honest — a bigger number buys more context, but it is not free.',
  '',
  '   IMPORTANT: a single useful memory is typically 250-400 characters, so a',
  '   budget below ~500 usually means **zero complete memories** get through.',
  '   If you want one fact, ask for at least 600. Ask for 1200+ only when the',
  '   request genuinely needs several memories.',
  '',
  'OUTPUT — one JSON object, nothing else:',
  '{"tier":"warm","chars":600,"why":"one clause"}',
  `tier must be one of: ${TIERS.join(' | ')}`,
].join("\n");

/**
 * Ask the model which tier this request needs.
 *
 * Never throws: on any failure it returns the program's default (warm), so a
 * flaky provider degrades the recall quality rather than breaking the turn.
 *
 * @param {object} opts
 * @param {string} opts.query - the incoming request / objective
 * @param {Array} opts.tierCounts - how many rows each tier currently has
 * @param {object} opts.config - the dsh-learning config
 * @param {Function} [opts.completeFn] - injectable for tests
 * @param {number} [opts.defaultChars]
 * @returns {Promise<{tier:string, chars:number, why:string, source:'model'|'fallback', error?:string}>}
 */
export async function planRecall(opts) {
  const {
    query,
    tierCounts = {},
    config,
    completeFn = complete,
    defaultChars = 600,
    defaultTier = 'warm',
    maxChars = 4000,
    minChars = 100,
    /**
     * 2026-12-09（评测发现的）：模型给的预算常常**小到装不下一条记忆**。
     *
     * 实测：问"dsh-learning 这个仓库放在哪个路径？"时模型给 200 字符，
     * 而一条有用的 env_fact 是 250-400 字符 ⇒ **零条完整记忆**能通过。
     * 在 21 例盲标评测上，A1 的精度因此只有 0.11，**低于普通 BM25 基线的 0.23**。
     *
     * ⇒ 预算有**地板**：装不下至少一条记忆的预算，等于没召回。
     * 地板默认 600（一条中等长度记忆 + 余量），且**不低于**调用方给的 minChars。
     */
    floorChars = 600,
  } = opts;

  const fallback = { tier: defaultTier, chars: defaultChars, why: 'provider unavailable', source: 'fallback' };
  if (!query || !String(query).trim()) return fallback;

  const counts = TIERS.map((t) => `${t}=${tierCounts[t] ?? 0}`).join(' ');
  const prompt = [
    `Request: ${String(query).slice(0, 800)}`,
    `Store now: ${counts}`,
    'Reply with one JSON object.',
  ].join('\n');

  try {
    const out = await completeFn(
      prompt,
      { ...config.llm, model: config.llm.models?.research ?? config.llm.model },
      { system: PROGRESSIVE_SYSTEM },
    );
    const text = typeof out === 'string' ? out : String(out?.text ?? '');
    const parsed = parsePlan(text);
    if (!parsed) return { ...fallback, error: 'unparsable' };
    // The model's budget request is clamped by the CALLER's ceiling, not just
    // by the parser's absolute bounds. A model asking for 4000 chars must not
    // be able to overrule a configured 1000-char injection limit — the model
    // chooses the *tier* and the *shape*, the operator sets the ceiling.
    //
    // AND there is a **floor**: a budget too small to hold one memory is
    // equivalent to no recall at all (see floorChars above).
    const floor = Math.max(minChars, floorChars);
    const chars = Math.min(maxChars, Math.max(floor, parsed.chars));
    return { ...parsed, chars, source: 'model' };
  } catch (err) {
    return { ...fallback, error: String(err?.message ?? err).slice(0, 160) };
  }
}

/**
 * Parse the model's plan. Strict: a malformed answer is dropped, never
 * "repaired" into a tier the model did not name.
 * @param {string} text
 * @returns {{tier:string, chars:number, why:string}|null}
 */
export function parsePlan(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  if (start === -1) return null;
  let obj;
  try {
    obj = JSON.parse(s.slice(start));
  } catch {
    return null;
  }
  const tier = String(obj?.tier ?? '').trim().toLowerCase();
  if (!TIERS.includes(tier)) return null;
  const chars = Number(obj?.chars);
  if (!Number.isFinite(chars) || chars <= 0) return null;
  return {
    tier,
    chars: Math.max(100, Math.min(4000, Math.round(chars))),
    why: String(obj?.why ?? '').slice(0, 160),
  };
}
