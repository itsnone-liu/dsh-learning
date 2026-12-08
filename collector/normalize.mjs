/**
 * Turn-level normalisation: raw session events -> one episode per turn.
 *
 * WHY PER TURN (not per session): a session is a container, not a unit of work.
 * The same session alternates between unrelated asks; a session-level "objective"
 * is fiction by the third turn. A turn has one request, one attempt chain, one
 * end state — that is what can be compared against another turn.
 *
 * WHY THE EPISODE IS A DIGEST: the raw log for one turn can be megabytes (tool
 * results dominate at ~56%). We keep the SHAPE (what was tried, what came back at
 * the edges, whether it failed, which cwd) and point back with evidence_refs.
 * The original log stays the source of truth; nothing here paraphrases it.
 * @module dsh-learning/collector/normalize
 */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { redact } from '../lib/redact.mjs';

const OUTCOME_FAIL = 'failed';
const OUTCOME_OK = 'ok';
const OUTCOME_UNKNOWN = 'unknown';

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Text of a user/message or assistant/message, ignoring tool-result wrappers. */
function messageText(data) {
  const blocks = data?.message?.content ?? data?.content ?? [];
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('\n');
}

/** Text of a tool/result, digging through the nested tool-result block. */
function toolResultText(data) {
  const blocks = data?.message?.content ?? [];
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool-result') {
      for (const inner of b.content ?? []) {
        if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text);
      }
    } else if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    }
  }
  return parts.join('\n');
}

function isRealUserMessage(data) {
  return (data?.source?.kind ?? '') === 'user';
}

/** Stable digest of a tool call, used to spot repeated identical attempts. */
export function attemptFingerprint(name, argsText) {
  const norm = String(argsText ?? '').replace(/\s+/g, ' ').trim();
  return `${name}:${createHash('sha1').update(norm).digest('hex').slice(0, 12)}`;
}

/**
 * @param {object[]} events parsed session log events (ordered)
 * @param {object} ctx { sessionId, machineId, project, rawBytes }
 * @returns {object[]} episodes
 */
export function normalizeSession(events, ctx, limits) {
  const turns = new Map();
  const order = [];
  let currentTurn = 0;

  for (const ev of events) {
    const type = ev?.type;
    const data = ev?.data ?? {};
    if (typeof data.turn === 'number') currentTurn = data.turn;
    if (type === 'turn/start') {
      currentTurn = data.turn ?? currentTurn + 1;
    }
    if (type === 'session' || type === 'session/end-seed') continue;

    let bucket = turns.get(currentTurn);
    if (!bucket) {
      bucket = {
        turn: currentTurn,
        started_at: ev?.time ?? 0,
        ended_at: null,
        requests: [],
        attempts: [],
        evidence: [],
        errors: [],
        cwds: [],
        turnEnd: null,
        assistantTexts: [],
      };
      turns.set(currentTurn, bucket);
      order.push(bucket);
    }
    bucket.ended_at = ev?.time ?? bucket.ended_at;
    if (ev?.seq !== undefined && bucket.evidence.length < 40) bucket.evidence.push(ev.seq);

    switch (type) {
      case 'user/message':
        if (isRealUserMessage(data)) {
          const text = messageText(data);
          if (text) bucket.requests.push(text);
        }
        break;
      case 'tool/call': {
        const args = String(data.arguments ?? '');
        const digest = attemptFingerprint(data.name ?? '?', args);
        const paths = [...args.matchAll(/(\/[\w./@+-]{3,})/g)].map((m) => m[1]).slice(0, 4);
        bucket.attempts.push({
          seq: ev?.seq,
          callId: data.callId ?? null,
          name: data.name ?? '?',
          digest,
          args: clip(args, limits.argDigestChars),
          paths,
        });
        break;
      }
      case 'tool/result': {
        const text = toolResultText(data);
        const isError = data?.message?.isError === true
          || (data?.message?.content ?? []).some((b) => b?.isError === true);
        const cwd = data?.meta?.cwd;
        if (cwd && !bucket.cwds.includes(cwd)) bucket.cwds.push(cwd);
        // Attach outcome to the matching attempt by callId when possible.
        const callId = data?.message?.source?.callId ?? data?.message?.toolCallId;
        const attempt = callId
          ? [...bucket.attempts].reverse().find((a) => a.callId === callId) ?? null
          : null;
        const record = {
          seq: ev?.seq,
          callId,
          isError,
          head: clip(text, limits.outputHeadChars),
          tail: text.length > limits.outputHeadChars + limits.outputTailChars
            ? clip(text.slice(-limits.outputTailChars), limits.outputTailChars)
            : '',
          chars: text.length,
        };
        if (attempt) {
          attempt.isError = isError;
          attempt.outputHead = record.head;
        } else if (!callId) {
          // Degenerate log without callIds: keep the result as its own attempt so
          // a failure is never silently dropped, but mark it as unattributed.
          bucket.attempts.push({
            seq: ev?.seq, callId: null, name: 'unattributed', digest: 'unattributed',
            args: '', paths: [], isError, outputHead: record.head,
          });
        }
        if (isError) bucket.errors.push({ seq: ev?.seq, head: record.head });
        break;
      }
      case 'agent/error':
        bucket.errors.push({ seq: ev?.seq, head: clip(String(data?.error?.message ?? data?.error ?? ''), limits.outputHeadChars) });
        break;
      case 'working-directory/change':
        if (data.cwd && !bucket.cwds.includes(data.cwd)) bucket.cwds.push(data.cwd);
        break;
      case 'assistant/message': {
        const text = messageText(data);
        if (text) bucket.assistantTexts.push(text);
        break;
      }
      case 'turn/end':
        bucket.turnEnd = data?.reason ?? null;
        break;
      default:
        break;
    }
  }

  const episodes = [];
  for (const bucket of order) {
    const objective = bucket.requests.join(' ⏎ ');
    if (!objective && bucket.attempts.length === 0) continue; // nothing happened
    episodes.push(buildEpisode(bucket, ctx, limits, objective));
  }
  return episodes;
}

/**
 * 从 turn/end 的 reason 里取出失败详情。
 *
 * 2026-12-08：DSH 的 turn/end 有三种形态——
 *   {kind:'completed'}                 无详情
 *   {kind:'error', error:{code,message}}  **有详情**
 *   {kind:'interrupted'}               无详情
 *
 * 原来只记 `kind`，把 `error` 整个丢了 → 真失败 episode 的 result/attempts
 * 都是空的 → 模型拿到这种种子**无从归纳**（实测：100% 输出 NOTHING）。
 *
 * 现在把 code + message 记下来，失败才有可归纳的内容。
 */
function turnEndErrorText(turnEnd) {
  if (!turnEnd || turnEnd.kind !== 'error') return '';
  const err = turnEnd.error;
  if (!err) return '';
  const code = String(err.code || '').trim();
  const message = String(err.message || '').trim();
  if (!code && !message) return '';
  return code ? `${code}: ${message}` : message;
}

/**
 * 从 turn/end 的 reason 里取出失败详情。
 *
 * 2026-12-08：DSH 的 turn/end 有三种形态——
 *   {kind:'completed'}                    无详情
 *   {kind:'error', error:{code,message}}  **有详情**
 *   {kind:'interrupted'}                  无详情
 *
 * 原来只存 `kind`，把 `turnEnd.error` 整个丢了——于是真失败 episode 的
 * result/attempts 都是空的，模型拿到这样的种子**无从归纳**
 * （实测：研究循环对这类种子 100% 输出 NOTHING）。
 */
function failureDetail(turnEnd) {
  const kind = turnEnd?.kind ?? '';
  if (kind === 'completed') return '';
  const err = turnEnd?.error;
  if (err) {
    const code = err.code ? String(err.code) : '';
    const msg = String(err.message ?? '').slice(0, 300);
    return [code, msg].filter(Boolean).join(' | ');
  }
  // interrupted / aborted：DSH 没给详情，只能说明是中断
  return kind === 'interrupted' ? '会话被中断（无错误详情）' : `turn_end:${kind}`;
}

function buildEpisode(bucket, ctx, limits, objective) {
  const attempts = bucket.attempts.slice(0, limits.maxAttemptsPerEpisode);
  const failedAttempts = attempts.filter((a) => a.isError === true);
  const reason = bucket.turnEnd?.kind ?? '';

  let outcome = OUTCOME_UNKNOWN;
  if (reason === 'completed' || reason === 'stop') outcome = failedAttempts.length > 0 ? OUTCOME_FAIL : OUTCOME_OK;
  else if (reason === 'error' || reason === 'aborted') outcome = OUTCOME_FAIL;
  else if (failedAttempts.length > 0) outcome = OUTCOME_UNKNOWN;

  const lastAssistant = bucket.assistantTexts.at(-1) ?? '';
  const failure = failureDetail(bucket.turnEnd);
  const result = (failure ? `FAILED: ${failure}\n` : '')
    + (clip(lastAssistant, limits.resultChars)
       || clip(attempts.at(-1)?.outputHead ?? '', limits.resultChars));
  const evidence = [...new Set(bucket.evidence)].slice(0, limits.maxEvidenceRefs);

  const signal = describeSignal(bucket, attempts);

  // 2026-12-07 修 P0-1（致命：整个 nightly 自 12-05 起 100% 崩溃）。
  //
  // 旧写法：`redact(JSON.stringify({...}))` 再 `JSON.parse` 回来。
  // 问题：redact 在 **JSON.stringify 之后** 对整串做正则替换，
  // 第三分支 `[^\s"',;]{8,}` 会把结尾的反斜杠一起吞掉——
  // `\\"` 被替换成 `\"`，JSON 的字符串终止引号被吃掉，
  // 字符串一路吞到下一个 `"`，结构崩掉 → JSON.parse 抛 SyntaxError。
  //
  // 实测复现：把毒会话
  //   session-bd8a9216-3512-47f7-81f9-0198ca39cc72
  // 重放，得到**完全相同的 position 5935**。
  //
  // 新写法：**对结构化字段分别 redact，再 JSON.stringify**。
  // 这样无论原文含什么转义，输出必然是合法 JSON——结构正确性不再依赖
  // 正则替换后的串还能不能被 parse 回来。
  const safeObjective = redact(objective);
  const safeResult = redact(result);
  const safeSignal = redact(signal);
  let argsHits = 0;
  const safeAttempts = attempts.map((a) => {
    const redactedArgs = redact(typeof a.args === 'string' ? a.args : JSON.stringify(a.args ?? null));
    argsHits += redactedArgs.hits;
    return {
      seq: a.seq,
      name: a.name,
      digest: a.digest,
      args: redactedArgs.text,
      paths: a.paths,
      isError: a.isError === true,
    };
  });

  return {
    episode_id: `${ctx.sessionId}#t${bucket.turn}`,
    session_id: ctx.sessionId,
    machine_id: ctx.machineId,
    project: ctx.project,
    started_at: bucket.started_at,
    ended_at: bucket.ended_at,
    objective: safeObjective.text,
    attempts: JSON.stringify(safeAttempts),
    result: safeResult.text,
    outcome,
    evidence_refs: JSON.stringify(evidence.map((seq) => ({ session_id: ctx.sessionId, seq }))),
    raw_bytes: ctx.rawBytes,
    signal: safeSignal.text,
    redaction_hits: safeObjective.hits + safeResult.hits + safeSignal.hits + argsHits,
  };
}

/**
 * Cheap deterministic flags. These are HINTS for the observer prompt, never
 * conclusions: "3 failed globs then a find that worked" is a fact about the turn;
 * "the agent assumed the wrong cwd" is an inference the model must justify.
 */
function describeSignal(bucket, attempts) {
  const flags = [];
  const fails = attempts.filter((a) => a.isError === true);
  if (fails.length >= 2) flags.push(`multi_fail(${fails.length})`);
  const digests = attempts.map((a) => a.digest);
  const repeated = digests.filter((d, i) => digests.indexOf(d) !== i);
  if (repeated.length) flags.push(`repeat_identical_call(${new Set(repeated).size})`);
  const searches = attempts.filter((a) => ['glob', 'grep', 'bash'].includes(a.name));
  if (searches.length >= 5) flags.push(`exploration_heavy(${searches.length})`);
  if (bucket.cwds.length > 1) flags.push(`cwd_changed(${bucket.cwds.length})`);
  if (bucket.errors.length) flags.push(`errors(${bucket.errors.length})`);
  if (bucket.turnEnd?.kind && bucket.turnEnd.kind !== 'completed') flags.push(`turn_end:${bucket.turnEnd.kind}`);
  // 2026-12-08：**记下失败的原因**。
  //
  // 原来只存 `kind`（"error"/"interrupted"），把 `turnEnd.error` 整个丢了——
  // 于是真失败 episode 的 result/attempts 都是空的，模型拿到这样的种子
  // **无从归纳**（实测：研究循环对这类种子 100% 输出 NOTHING）。
  //
  // DSH 的 reason 里有详情：`{kind:'error', error:{code, message}}`，
  // message 形如 "429: {...该模型当前访问量过大...}"。
  if (bucket.turnEnd?.error?.message) {
    flags.push(`turn_end_msg:${String(bucket.turnEnd.error.message).slice(0, 160).replace(/\s+/g, ' ')}`);
  }
  if (bucket.turnEnd?.error?.code) flags.push(`turn_end_code:${bucket.turnEnd.error.code}`);
  return flags.join(' ');
}