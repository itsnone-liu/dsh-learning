/**
 * Minimal OpenAI-compatible client for the offline learning pass.
 *
 * WHY NOT `ctx.llm`: the learning job runs OUTSIDE the agent (cron -> short lived
 * process). Borrowing the harness' llm service would mean loading the whole
 * plugin graph just to send one prompt, and would tie the learner to a DSH
 * version. A plain HTTP call is the smallest thing that works and is trivially
 * testable with a stub server.
 *
 * Key resolution order (never logs the secret):
 *   1. DSH_LEARNING_API_KEY
 *   2. the env vars listed in config.llm.apiKeyEnvCandidates
 *   3. ~/.dsh/.credentials.yaml `refs:` entries (the harness stores them inline)
 * @module dsh-learning/learner/llm
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** Parse just the `refs:` mapping out of the harness credentials file. */
export function readCredentialRefs(path = join(homedir(), '.dsh', '.credentials.yaml')) {
  if (!existsSync(path)) return {};
  const out = {};
  let inRefs = false;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
    if (inRefs && /^\S/.test(line)) { inRefs = false; continue; }
    if (!inRefs) continue;
    const m = line.match(/^\s+([A-Z0-9_]+)\s*:\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

/** Resolve the API key without ever returning it in logs/errors. */
export function resolveApiKey(cfg) {
  if (cfg.apiKey) return { key: cfg.apiKey, source: 'config' };
  for (const name of cfg.apiKeyEnvCandidates ?? []) {
    const v = process.env[name];
    if (v && v.length > 8) return { key: v, source: `env:${name}` };
  }
  const refs = readCredentialRefs();
  for (const name of cfg.apiKeyEnvCandidates ?? []) {
    if (refs[name] && String(refs[name]).length > 8) return { key: refs[name], source: `credentials:${name}` };
  }
  return { key: '', source: 'none' };
}

/**
 * True when the endpoint refused the INPUT (not the request shape): DashScope/百炼
 * answers 400 with `data_inspection_failed` when its moderation dislikes the text.
 * Retrying identical text can never succeed, and it is not an auth or quota problem,
 * so it must not be treated as "model unavailable" (which would stop the night's run).
 */
export function isContentBlocked(error) {
  if (!(error instanceof LlmError) || error.status !== 400) return false;
  return String(error.body ?? '').includes('data_inspection_failed');
}

/**
 * Copy a config with one task tier applied. Every call site names its tier so the
 * model choice is visible at the point of use, not buried in a global.
 */
function isDashScope(baseURL = '') {
  return /aliyuncs\.com|dashscope/i.test(baseURL);
}

export function withModel(cfg, tier) {
  const model = cfg.models?.[tier];
  return model ? { ...cfg, model } : cfg;
}

/**
 * 按任务分派到**独立 provider**（2026-12-08）。
 *
 * 为什么需要：认知重构要走 llmapi 的 gemini-4-neon——那是另一个 endpoint
 * + 另一把 key，跟百炼不是一套凭据。只换 model 名是不够的。
 *
 * 降级：provider 不可用（没配 key / 没配 baseURL）时**回落到主 provider**，
 * 而不是让整条重构链路挂掉。抽象是低频活动，挂了不值得；
 * 但更不能因此静默用弱模型——回落要**记下来**。
 *
 * @param {object} cfg
 * @param {string} tier 任务名（reconstruct / research / reflect / extract / digest）
 * @returns {{cfg: object, provider: string, degraded: boolean}}
 */
export function withProvider(cfg, tier) {
  const name = cfg.providerByTier?.[tier];
  if (!name) return { cfg: withModel(cfg, tier), provider: 'default', degraded: false };

  const prov = cfg.providers?.[name];
  if (!prov) {
    return { cfg: withModel(cfg, tier), provider: 'default', degraded: true,
             reason: `provider ${name} 未配置` };
  }
  const model = cfg.models?.[tier];
  // 凭据可能来自 env 或 ~/.dsh/.credentials.yaml —— 用同一个解析器，
  // 别自己写一套只看 env 的检查（那会让 credentials.yaml 里注册的 key 失效）。
  const resolved = resolveApiKey({
    apiKey: prov.apiKey,
    apiKeyEnvCandidates: prov.apiKeyEnvCandidates,
  });
  if (!resolved.key) {
    return { cfg: withModel(cfg, tier), provider: 'default', degraded: true,
             reason: `provider ${name} 没有可用凭据` };
  }
  return {
    cfg: {
      ...cfg,
      baseURL: prov.baseURL,
      apiKey: resolved.key,
      apiKeyEnvCandidates: prov.apiKeyEnvCandidates,
      timeoutMs: prov.timeoutMs ?? cfg.timeoutMs,
      maxOutputTokens: prov.maxOutputTokens ?? cfg.maxOutputTokens,
      ...(model ? { model } : {}),
    },
    provider: name,
    degraded: false,
  };
}

export class LlmError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.body = body;
  }
}

/**
 * One chat completion. Returns { text, usage, model }.
 * Retries once on 429/5xx with a short backoff; never retries a 4xx auth error.
 */
export async function complete(prompt, cfg, { system = '', temperature = 0 } = {}) {
  const { key, source } = resolveApiKey(cfg);
  if (!key) {
    throw new LlmError(
      `no API key found (looked at DSH_LEARNING_API_KEY, ${(cfg.apiKeyEnvCandidates ?? []).join(', ')}, ~/.dsh/.credentials.yaml refs)`,
    );
  }
  const body = {
    model: cfg.model,
    temperature,
    max_tokens: cfg.maxOutputTokens ?? 700,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: prompt },
    ],
    // MEASURED PROBLEM: deepseek-v4.1-flash is a reasoning model. With thinking
    // on, a 3349-char observer prompt spent all 900 output tokens on
    // reasoning_content and returned an EMPTY message (usage: reasoning_tokens
    // 900 / text_tokens 0) while reporting finish_reason "length". An empty
    // extraction is indistinguishable from "nothing to learn", so this silently
    // deleted real work from the corpus.
    // `enable_thinking:false` is honoured by the endpoint (verified: 0 reasoning
    // tokens, direct answer). Batch extraction does not need a chain of thought.
    // enable_thinking is a DashScope parameter. Sending it to an OpenAI-compatible
    // endpoint is at best ignored and at worst a 400, so it is provider-scoped.
    ...(isDashScope(cfg.baseURL) && cfg.disableThinking !== false ? { enable_thinking: false } : {}),
    ...(cfg.extraBody ?? {}),
  };
  const url = `${cfg.baseURL.replace(/\/$/, '')}/chat/completions`;

  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 120_000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          // ⚠️ 2026-12-12（R1）：经受保护的模型网关调用时，
          // 网关要**认证调用者身份**（本地 HTTP 地址不等于身份认证）。
          // ⇒ 额外请求头从配置来（cfg.extraHeaders），
          //    不硬编码、不进日志。
          ...(cfg.extraHeaders ?? {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        lastError = new LlmError(`llm http ${res.status} (${source})`, { status: res.status, body: text.slice(0, 400) });
        if (res.status === 429 || res.status >= 500) continue;
        throw lastError;
      }
      const json = await res.json();
      const message = json?.choices?.[0]?.message ?? {};
      const text = message.content ?? '';
      const reasoning = message.reasoning_content ?? '';
      return {
        text: String(text),
        reasoningChars: String(reasoning).length,
        finishReason: json?.choices?.[0]?.finish_reason ?? '',
        usage: json?.usage ?? null,
        model: json?.model ?? cfg.model,
      };
    } catch (error) {
      lastError = error instanceof LlmError ? error : new LlmError(`llm request failed: ${error.message}`);
      if (error?.name === 'AbortError') throw new LlmError('llm request timed out');
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new LlmError('llm request failed');
}