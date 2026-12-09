#!/usr/bin/env node
/**
 * CLI: 低频反思（方案 §6 / P1-2）。
 *
 *   node cli/reflect.mjs              # 跑一次反思（受间隔限制）
 *   node cli/reflect.mjs --force      # 忽略间隔，强制跑一次
 *   node cli/reflect.mjs --dry-run    # 只组装材料，不调模型
 *   node cli/reflect.mjs --status     # 只看上次反思是什么时候、结果是什么
 *
 * ## 为什么需要它
 *
 * 交接文档第十一节写的："`cli/reconstruct.mjs` 必须先补 ——
 * 重构现在只有库函数，CLI 和 nightly 都进不去。"
 *
 * 这个文件就是那个入口。但它做的是**反思**（重新审视已有体系），
 * 不是**认知重构**（产出一个新框架）。两者的区别在 `learner/reflect.mjs`
 * 的模块注释里。
 *
 * ## 间隔
 *
 * 默认**每周一次**（`DSH_LEARNING_REFLECTION_INTERVAL_DAYS`）。
 * 间隔用 `meta` 表记（`reflect_last_at`），不是靠文件时间戳 ——
 * 因为 meta 表跟着库走，复制库就复制了间隔状态。
 *
 * ⚠️ **间隔不是"配额"**：到点就跑，跑出来的结果可能是"不需要改变"，
 * 那也是完整结果。**没有"必须产出"的压力。**
 */
import { config } from '../config.mjs';
import { openStore, getMeta, setMeta, recordStage } from '../store/db.mjs';
import { runReflection } from '../learner/reflect.mjs';
import { listTrail } from '../store/db.mjs';

// ⚠️ `name` 是**不带** `--` 的裸名（'status'），这里才加前缀。
//
// 踩过的坑：写成 `has('--status')` 时模板拼出的是 `----status`，
// `process.argv.includes()` 永远为 false ⇒ **所有开关都失效**，
// 而且症状是"命令行参数被完全忽略"，看不出是这里错了。
const has = (name) => process.argv.includes(`--${name}`);
const force = has('force');
const dryRun = has('dry-run');
const statusOnly = has('status');

/** 间隔用的 meta key。 */
const LAST_AT_KEY = 'reflect_last_at';

const db = openStore(config.dbPath);

function fail(message, code = 2) {
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(code);
}

try {
  const lastAt = Number(getMeta(db, LAST_AT_KEY, '0'));
  const intervalMs = config.reflectionIntervalDays * 86_400_000;
  const dueAt = lastAt + intervalMs;
  const due = force || Date.now() >= dueAt;

  if (statusOnly) {
    const trails = listTrail(db, { seedRef: 'periodic', limit: 10 })
      .filter((t) => t.seed_kind === 'reflect');
    console.log(JSON.stringify({
      ok: true,
      enabled: config.reflectionEnabled,
      intervalDays: config.reflectionIntervalDays,
      last_at: lastAt || null,
      last_at_iso: lastAt ? new Date(lastAt).toISOString() : null,
      due_at: lastAt ? new Date(dueAt).toISOString() : null,
      due: due || lastAt === 0,
      history: trails.map((t) => ({
        at: new Date(t.at).toISOString(),
        conclusion: t.conclusion,
        cognition_id: t.cognition_id,
      })),
    }, null, 2));
    process.exit(0);
  }

  if (!config.reflectionEnabled) {
    console.log(JSON.stringify({ ok: true, skipped: true, reason: 'disabled' }, null, 2));
    process.exit(0);
  }

  if (!due && !dryRun) {
    console.log(JSON.stringify({
      ok: true,
      skipped: true,
      reason: 'not_due',
      last_at: new Date(lastAt).toISOString(),
      next_at: new Date(dueAt).toISOString(),
      interval_days: config.reflectionIntervalDays,
    }, null, 2));
    process.exit(0);
  }

  const stats = await runReflection(db, config, { dryRun });

  // 只在**真的跑了**（不是跳过、不是失败）时推进间隔。
  //
  // ⚠️ provider 故障 / 预算耗尽 / 解析失败 ⇒ **不推进间隔**：
  // 下次还会再试。而"不需要改变"⇒ **推进间隔**（它是一次完整的反思）。
  const completed = stats.outcome && !['error', 'parse_error', 'provider_blocked', 'skipped'].includes(stats.outcome);
  if (completed && !dryRun) {
    setMeta(db, LAST_AT_KEY, Date.now());
  }

  console.log(JSON.stringify({
    ok: stats.error ? false : true,
    dryRun,
    completed,
    outcome: stats.outcome,
    action: stats.action,
    cognition_id: stats.cognition_id,
    note_id: stats.note_id,
    error: stats.error,
    problems: stats.problems,
    provider: stats.provider,
    degraded: stats.degraded,
    calls: stats.calls,
    next_at: completed && !dryRun
      ? new Date(Date.now() + intervalMs).toISOString()
      : null,
  }, null, 2));

  process.exit(stats.error && stats.outcome === 'error' ? 2 : 0);
} finally {
  db.close();
}
