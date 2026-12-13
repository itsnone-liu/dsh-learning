/**
 * Central configuration. Everything is env-overridable so a cron entry can tune a
 * single run without touching code, and so tests can point at a temp home.
 *
 * Deliberate defaults (see docs/04-minimal-design.md):
 *   - bounded work per run   : 40 sessions / 40 MB of raw log
 *   - shadow mode by default : learning never writes into the live agent's recall
 *   - no timers              : scheduling is the caller's job (cron + flock)
 * @module dsh-learning/config
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = process.env.DSH_LEARNING_HOME || join(homedir(), '.dsh-learning');

/**
 * 加载 `~/.dsh/learning.env`（如果存在）。
 *
 * ## 为什么需要
 *
 * 每台机器的 LLM key 不一样（芒种用 token-plan 网关的 BAILIAN key，
 * 处暑用 TOKENPLAN_API_KEY，CI 用 llmapi）。把它们写进 cron 命令行
 * 很难看也不安全 ⇒ **key 存在机器自己的文件里**，配置随机器走。
 *
 * 规则：
 *   - 文件不存在 ⇒ 什么都不做（不是错误）
 *   - **已存在的环境变量优先**（显式设置应当压过文件）
 *   - 只认 `KEY=VALUE` 与 `export KEY=VALUE`，忽略注释与空行
 */
function loadEnvFile() {
  const path = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'learning.env');
  if (!existsSync(path)) return;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    // 去掉行尾注释与引号
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    if (process.env[key] === undefined || process.env[key] === '') {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = {
  home: HOME,
  dbPath: process.env.DSH_LEARNING_DB || join(HOME, 'learning.db'),
  pauseFile: join(HOME, 'PAUSE'),
  lockFile: join(HOME, 'run.lock'),
  logFile: join(HOME, 'learning.log'),

  // Where the harness keeps session logs and session metadata.
  dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
  sessionsRoot: process.env.DSH_LEARNING_SESSIONS || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions'),
  archiveRoot: process.env.DSH_LEARNING_ARCHIVE || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions-archive'),
  // Additional session roots (other DSH homes, another machine's rsynced store).
  // Comma-separated; every root is collected with the same code path.
  extraSessionRoots: (process.env.DSH_LEARNING_EXTRA_ROOTS || '')
    .split(',').map((s) => s.trim()).filter(Boolean),
  // Foreign roots must not inherit THIS machine's identity: env facts scoped to a
  // machine are filtered by id, so mislabelling would leak another host's paths as
  // if they were local. Format: "path=machine-id,path=machine-id".
  rootMachines: Object.fromEntries(
    (process.env.DSH_LEARNING_ROOT_MACHINES || '')
      .split(',').map((s) => s.trim()).filter(Boolean)
      .map((pair) => {
        const i = pair.lastIndexOf('=');
        return i === -1 ? null : [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
      })
      .filter(Boolean),
  ),

  // Per-run budgets: a run that hits either limit stops cleanly and the next run
  // continues from the checkpoint.
  maxSessionsPerRun: int('DSH_LEARNING_MAX_SESSIONS', 40),
  maxRawBytesPerRun: int('DSH_LEARNING_MAX_BYTES', 40 * 1024 * 1024),
  maxEventsPerSession: int('DSH_LEARNING_MAX_EVENTS', 20000),

  // Episode shaping: how much of one turn we keep. These are the ONLY knobs that
  // decide prompt size downstream, so they stay small on purpose.
  objectiveChars: int('DSH_LEARNING_OBJECTIVE_CHARS', 400),
  resultChars: int('DSH_LEARNING_RESULT_CHARS', 600),
  argDigestChars: int('DSH_LEARNING_ARG_CHARS', 200),
  outputHeadChars: int('DSH_LEARNING_OUT_HEAD', 200),
  outputTailChars: int('DSH_LEARNING_OUT_TAIL', 300),
  maxAttemptsPerEpisode: int('DSH_LEARNING_MAX_ATTEMPTS', 24),
  maxEvidenceRefs: int('DSH_LEARNING_MAX_EVIDENCE', 12),

  // Recall / injection ceiling. Shadow mode reports what WOULD be injected.
  recallTokens: int('DSH_LEARNING_RECALL_ITEMS', 3),
  recallMaxChars: int('DSH_LEARNING_RECALL_CHARS', 1000),

  llm: {
    // Resolution order is documented in learner/llm.mjs.
    baseURL: process.env.DSH_LEARNING_BASE_URL || 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    model: process.env.DSH_LEARNING_MODEL || 'deepseek-v4.1-flash',
    // Per-task tiers (review 2026-12-03-2 §3): cheap Flash for extraction and
    // compression, the strong model only where reasoning actually pays — cross-episode
    // association and abstraction. Costs stay where the intelligence is needed.
    models: {
      extract: process.env.DSH_LEARNING_MODEL_EXTRACT || process.env.DSH_LEARNING_MODEL || 'deepseek-v4.1-flash',
      digest: process.env.DSH_LEARNING_MODEL_DIGEST || process.env.DSH_LEARNING_MODEL || 'deepseek-v4.1-flash',
      // Association and abstraction run on the pro model (user decision 2026-12-03):
      // reasoning is what the money is for; extraction stays on Flash because it is a
      // classification task that reasoning actively hurts (see learner/llm.mjs).
      research: process.env.DSH_LEARNING_MODEL_RESEARCH || 'deepseek-v4-pro',
      reflect: process.env.DSH_LEARNING_MODEL_REFLECT || 'deepseek-v4-pro',
      // 2026-12-08:认知重构用**独立的 provider**——重构要走 llmapi 的
      // gemini-4-neon(用户点名:"neon 特别善于制造新点子,llmapi 可以用")。
      //
      // 为什么单独配 provider 而不是只换 model 名:llmapi 是另一个
      // endpoint + 另一把 key,跟百炼不是一套凭据。provider 机制让
      // 不同任务能用不同端点,且**某个 provider 不可用时能降级**,
      // 而不是整条重构链路挂掉。
      reconstruct: process.env.DSH_LEARNING_MODEL_RECONSTRUCT || 'gemini-4-neon',
    },
    // 2026-12-08:按任务分派的独立 provider。
    // 每个 provider 有自己的 baseURL / model / key;缺一个就降级到主 provider。
    providers: {
      llmapi: {
        baseURL: process.env.DSH_LEARNING_LLMAPI_BASE_URL || 'https://llmapi.pro/v1',
        apiKey: process.env.DSH_LEARNING_LLMAPI_API_KEY || '',
        apiKeyEnvCandidates: (process.env.DSH_LEARNING_LLMAPI_KEY_ENVS || 'LLMAPI_API_KEY').split(','),
        timeoutMs: int('DSH_LEARNING_LLMAPI_TIMEOUT_MS', 180000),
        // neon 要的是"想出新点子",不是精确抽取——给足输出预算。
        maxOutputTokens: int('DSH_LEARNING_LLMAPI_MAX_TOKENS', 2000),
      },
    },
    // 哪个任务用哪个 provider(provider 名必须在 providers 里)
    providerByTier: {
      reconstruct: process.env.DSH_LEARNING_PROVIDER_RECONSTRUCT || 'llmapi',
    },
    // 2026-12-12（R1）：经**受保护的模型网关**出站时，把调用者令牌带上。
    // 形如 {"X-CI-Caller-Token": "..."}。
    // ⚠️ 这不是上游凭据——上游 key 由网关持有；这里只是"我是谁"的证明。
    extraHeaders: (() => {
      const raw = process.env.DSH_LEARNING_EXTRA_HEADERS || '';
      if (!raw.trim()) return {};
      try {
        const obj = JSON.parse(raw);
        return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
      } catch {
        return {};
      }
    })(),
    apiKey: process.env.DSH_LEARNING_API_KEY || '',
    apiKeyEnvCandidates: (process.env.DSH_LEARNING_KEY_ENVS || 'TOKENPLAN_API_KEY,DASHSCOPE_TOKENPLAN_API_KEY,DASHSCOPE_API_KEY').split(','),
    timeoutMs: int('DSH_LEARNING_LLM_TIMEOUT_MS', 120000),
    maxOutputTokens: int('DSH_LEARNING_LLM_MAX_TOKENS', 700),
    // Batch extraction is a classification task; a reasoning chain costs the whole
    // output budget and yields an empty answer on this endpoint. See learner/llm.mjs.
    disableThinking: process.env.DSH_LEARNING_THINKING !== 'on',
    // Per-provider request extras. DashScope needs enable_thinking:false; an
    // OpenAI-compatible endpoint (codex-proxy) instead wants reasoning_effort.
    // Kept as raw JSON so a new provider needs no code change.
    extraBody: (() => {
      try { return JSON.parse(process.env.DSH_LEARNING_EXTRA_BODY || '{}'); } catch { return {}; }
    })(),
    maxPromptChars: int('DSH_LEARNING_LLM_PROMPT_CHARS', 14000),
    maxCallsPerRun: int('DSH_LEARNING_LLM_CALLS', 20),
  },

  // ── session units (docs/08 §2) ─────────────────────────────────────────────
  // A chunk is what one L1 note call reads; a digest is what the session observer
  // reads. Both are capped so a monstrous session degrades into more notes rather
  // than a "prompt_too_large" dead end.
  unitChunkChars: int('DSH_LEARNING_UNIT_CHUNK_CHARS', 6000),
  unitEpisodeChars: int('DSH_LEARNING_UNIT_EPISODE_CHARS', 1600),
  unitDigestChars: int('DSH_LEARNING_UNIT_DIGEST_CHARS', 9000),
  unitNoteChars: int('DSH_LEARNING_UNIT_NOTE_CHARS', 900),
  unitMaxDepth: int('DSH_LEARNING_UNIT_MAX_DEPTH', 3),
  sessionUnitsPerRun: int('DSH_LEARNING_UNITS_PER_RUN', 6),
  // 2026-12-13：单个 unit 的调用上限 / 审核阻断上限。
  // 背景：一个 20 集的会话被内容审核拒绝后，二分重试把整晚 20 次调用吃光，
  // L2 一次都没跑到；且该会话没有 watermark，每晚被重新选中——学习永久停摆。
  unitMaxCalls: int('DSH_LEARNING_UNIT_CALLS', 8),
  unitMaxBlocked: int('DSH_LEARNING_UNIT_BLOCKED', 2),

  // Researcher loop (docs/08 §3): bounded, and the bound is the only reason a
  // "free" research loop cannot spend a night exploring forever.
  researchSeedsPerRun: int('DSH_LEARNING_RESEARCH_SEEDS', 6),
  researchRounds: int('DSH_LEARNING_RESEARCH_ROUNDS', 2),
  researchCallsPerSeed: int('DSH_LEARNING_RESEARCH_CALLS', 6),
  researchEvidenceChars: int('DSH_LEARNING_RESEARCH_EVIDENCE', 6000),
  researchOpenSampleRatio: int('DSH_LEARNING_RESEARCH_OPEN_PCT', 40),
  // At least this many seeds per night must come from a project that is NOT the
  // dominant one. Without it the store is 90% one project and cross-project
  // evidence (the only way `methodology` can ever be earned) never accumulates.
  researchForeignSeeds: int('DSH_LEARNING_RESEARCH_FOREIGN', 1),
  // 2026-12-10：认知线索作为研究种子的预算（方案 §5-2）。
  //
  // 很小（默认 1 个/晚）：线索是**未经验证**的材料，让它占满研究预算
  // 就等于让噪声挤掉从真实失败里长出来的种子。
  researchNoteSeeds: int('DSH_LEARNING_RESEARCH_NOTE_SEEDS', 1),

  // ── 低频反思（方案 §6 / P1-2）────────────────────────────────────
  //
  // ⚠️ **不设"不需要"的���例**，也不设"产出率"目标（用户 2026-12-10 纠正）。
  // 十次反思全部不产生新框架是正常的；连续几次都产生有价值认识也是正常的。
  // 比例是外部强加的优化目标，会反向污染判断。**只记录，不考核。**
  //
  // 频率：默认**每周一次**（"仅作为兜底机会"，方案 §6.3）。
  // 反思是一次全量回顾，材料越全越值得做 —— 所以它天生是低频的。
  reflectionEnabled: int('DSH_LEARNING_REFLECTION_ENABLED', 1) > 0,
  reflectionIntervalDays: int('DSH_LEARNING_REFLECTION_INTERVAL_DAYS', 7),
  // 单次反思的材料上限（不是筛选阈值，是"给模型看多少"的预算）。
  reflectionMaxEpisodes: int('DSH_LEARNING_REFLECTION_EPISODES', 12),
  reflectionMaxCognitions: int('DSH_LEARNING_REFLECTION_COGNITIONS', 24),
  // Topic units cost one mapper call + a couple of research calls; one per night is
  // enough to keep cross-project evidence accumulating without dominating the budget.
  topicResearchPerRun: int('DSH_LEARNING_TOPICS_PER_RUN', 1),
  // 2026-12-07：topic 种子被反复研究（实测 model_topic_1 研究了 23 次，
  // 每次 NOTHING）——预算全花在重复确认同一件事上。加冷却期。
  topicResearchCooldownDays: int('DSH_LEARNING_TOPIC_COOLDOWN_DAYS', 14),

  // Capacity governance for cognition rows (mirrors the diagnosis: a store that
  // only grows is worse than no store).
  activeMaxRecords: int('DSH_LEARNING_ACTIVE_MAX', 300),
  activeMaxChars: int('DSH_LEARNING_ACTIVE_CHARS', 120000),
  retireIdleDays: int('DSH_LEARNING_RETIRE_DAYS', 30),
};

export function isPaused() {
  try {
    return require_fs_exists(config.pauseFile);
  } catch {
    return false;
  }
}

// Local import kept at the bottom so the module has no side effects at load time.
import { existsSync, readFileSync } from 'node:fs';
function require_fs_exists(p) {
  return existsSync(p);
}