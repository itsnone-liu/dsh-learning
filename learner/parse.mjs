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

/**
 * Abstract kinds are produced by the researcher loop only (docs/08 §4). They carry a
 * longer body because a generalisation needs its boundary and its counterexample —
 * 300 chars cannot hold "this holds here, not there, and here is the case that broke
 * the earlier version".
 *
 * 2026-12-07 加 `framework`：**与方法论并列，不是更高一层**。
 *   methodology —— 由**归纳**得来（跨经历关联 + 验证），门槛是 3+ session 或 2+ 项目
 *   framework   —— 由**类比/概念重构**得来（跨领域借用 + 结构映射），
 *                  门槛是"能推出当前体系推不出的、且可被数据检验的问题"
 * 两者相辅相成：框架是方法论的基础，方法论是框架的应用。
 * 两者**不能互相替代**——framework 不能因为"有 3 个 session 支持"就 active
 * （那是 methodology 的门槛），methodology 也不能因为"来自类比"就 active。
 */
export const ABSTRACT_KINDS = new Set(['insight', 'methodology', 'framework']);
export const ALL_KINDS = new Set([...KINDS, ...ABSTRACT_KINDS]);
export const KIND_MAX_CHARS = { insight: 800, methodology: 1200, framework: 1200 };

/**
 * 认知的**来源**（第 0 步新增维度，与 kind 正交）。
 *
 *   induction —— 由我们自己的经历归纳而来。走严格闸门：只许引用经历。
 *   analogy   —— 跨领域类比/概念重构而来。**生成期开放**（可以借用模型权重里的
 *                其他领域知识），**验证期严格**（必须过"新问题可检验"判据）。
 *   external  —— 明确标注"这不是从我们经验里长出来的"（如外部资料整理）。
 *
 * 这个维度是"假设和概念的生成应该尽量开放，证据和结论的验证应该保持严格"
 * 这条原则在代码里的落点：origin 决定生成期能用什么，status 决定验证期怎么算。
 */
export const ORIGINS = new Set(['induction', 'analogy', 'external']);
export const DEFAULT_ORIGIN = 'induction';
export const SCOPES = new Set(['machine', 'project', 'user']);
export const OPS = new Set(['ADD', 'EDIT', 'MERGE', 'RETIRE']);

// 2026-12-13：观察器实际上会看到 `TURN <episode_id>`，而 episode_id 的形状是
// `sessionId#tN`。它照抄这个形状写证据，旧正则只认 `sessionId:seq`，于是整行
// 以 no_evidence 被丢掉——实测 backfill 175 行里有一半是这个原因。
// 三种写法都收：`session:seq` / `session#tN` / `session:tN`（模型混用）。
// 前两种保持原样；`session:tN` 归一成 episode 形式，下游 parseEvidenceRef 能解析。
const COLON_SEQ_RE = /^[\w:./@-]+:\d+$/;

function splitLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Accept refs shaped `sessionId:seq`, `sessionId#tN`, or `sessionId:tN`. */
export function parseEvidence(raw) {
  const parts = String(raw ?? '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const good = [];
  const bad = [];
  for (const p of parts) {
    const ep = /^(.+?)#t?(\d+)$/.exec(p) || /^(.+?):t(\d+)$/.exec(p);
    if (ep) { good.push(`${ep[1]}#t${ep[2] ?? ep[3]}`); continue; }
    if (COLON_SEQ_RE.test(p)) { good.push(p); continue; }
    bad.push(p);
  }
  return { refs: good, dropped: bad };
}

/**
 * Parse observer output.
 * @returns {{candidates: object[], none: boolean, rejected: object[]}}
 */
/**
 * Parse the researcher loop's turn. The contract is strict JSON in one of two shapes:
 *   {"question": "...", "calls": [{"tool": "ep.search", "args": {...}}]}
 *   {"conclude": {"type": "NEW_COGMENT|METHODOLOGY|REFINE|NOTHING", ...}}
 * A fenced block is tolerated; anything else returns {error} rather than guessing —
 * a misparsed research turn would silently produce knowledge nobody asked for.
 */
export function parseResearch(text) {
  const raw = String(text ?? '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : raw).trim();
  let obj;
  try {
    obj = JSON.parse(body);
  } catch {
    // Tolerate one leading sentence before the JSON object.
    const start = body.indexOf('{');
    if (start === -1) return { error: 'not_json' };
    try { obj = JSON.parse(body.slice(start)); } catch { return { error: 'bad_json' }; }
  }
  if (obj && typeof obj === 'object' && obj.conclude) return { conclude: obj.conclude };
  if (obj && Array.isArray(obj.calls)) {
    return { question: String(obj.question ?? '').slice(0, 300), calls: obj.calls.slice(0, 3) };
  }
  return { error: 'unknown_shape' };
}

export function parseObserver(text, { maxContentChars = 400 } = {}) {
  const lines = splitLines(text);
  if (lines.length === 1 && /^NONE\b/i.test(lines[0])) return { candidates: [], none: true, rejected: [] };
  const candidates = [];
  const rejected = [];
  for (const line of lines) {
    if (/^NONE$/i.test(line)) continue;
    const parts = line.split('|').map((s) => s.trim());
    // 内容里带 `|`（shell 管道、`"UNKNOWN | stream..."`）时，旧写法把第 6 段
    // 当证据，证据永远解析不出来。字段是两端固定的：前 4 段 + 证据在最后一段，
    // 中间的全部归内容。允许模型在末尾多打一个 `|`。
    if (parts.length > 6 && parts[parts.length - 1] === '') parts.pop();
    if (parts.length < 6 || parts[0].toUpperCase() !== 'CAND') {
      rejected.push({ line, reason: 'not_a_cand_line' });
      continue;
    }
    const [, kind, scope, confidenceRaw] = parts;
    const evidenceRaw = parts[parts.length - 1];
    const content = parts.slice(4, -1).join(' | ');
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