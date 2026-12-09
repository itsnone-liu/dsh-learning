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
import { machineId } from '../collector/collect.mjs';
import {
  recordOpportunity, listOpportunities, updateOpportunityStatus, opportunityCounts,
} from '../store/opportunity.mjs';

// ⚠️ `name` 是**不带** `--` 的裸名（'status'），这里才加前缀。
//
// 踩过的坑：写成 `has('--status')` 时模板拼出的是 `----status`，
// `process.argv.includes()` 永远为 false ⇒ **所有开关都失效**，
// 而且症状是"命令行参数被完全忽略"，看不出是这里错了。
const has = (name) => process.argv.includes(`--${name}`);
const force = has('force');
const dryRun = has('dry-run');
const statusOnly = has('status');

/** 取 flag 的值。下一个 token 是 flag 或不存在 ⇒ 返回 fallback。 */
function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

/**
 * 位置参数解析：跳过吃值的 flag 及其值。
 *
 * ⚠️ 与 memory.mjs 同款坑：不能简单 `filter(a => !a.startsWith('--'))`，
 * 那样会把 flag 的**值**也当成位置参数。
 */
const VALUE_FLAGS = new Set([
  'type', 'summary', 'project', 'stage', 'evidence', 'limit', 'scope', 'status',
]);
const positionals = [];
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const name = tok.slice(2);
      if (!name.includes('=') && VALUE_FLAGS.has(name)) i += 1;
      continue;
    }
    positionals.push(tok);
  }
}

/** 子命令：opp（记录/列出反思机会）。 */
const cmd = positionals[0] ?? 'run';

/** 间隔用的 meta key。 */
const LAST_AT_KEY = 'reflect_last_at';

/** 本机标识（事件作用域的默认值）。 */
const machine = String(arg('machine', '') || machineId());
/** 当前项目（可选）：限定材料优先取哪个项目的。 */
const project = (() => {
  const v = arg('project', null);
  return typeof v === 'string' ? v : null;
})();

const db = openStore(config.dbPath);

function fail(message, code = 2) {
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(code);
}

try {
  // ── opp 子命令：反思机会事件（方案 §6.3）─────────────────────────
  if (cmd === 'opp') {
    const sub = positionals[1] ?? 'list';
    if (sub === 'add') {
      const type = String(arg('type', '') ?? '').trim();
      const summary = String(arg('summary', '') ?? '').trim();
      const projectId = arg('project', null);
      const stage = arg('stage', null);
      const evidenceRaw = arg('evidence', '');
      const evidence = typeof evidenceRaw === 'string'
        ? evidenceRaw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
        : [];
      // ⚠️ agent_scope 参与事件的 id（2026-12-10 用户审阅第 6 条）：
      // 多个 Agent 共用同一个库时，不同 Agent 的同名项目必须**不碰撞**。
      // 默认用本机 machine id —— 那就是"哪个 agent"的天然标识。
      const scopeRaw = arg('scope', null);
      const agentScope = (typeof scopeRaw === 'string' && scopeRaw)
        ? scopeRaw
        : (String(arg('machine', '') || '') || machine);
      try {
        const res = recordOpportunity(db, {
          type,
          summary,
          project_id: typeof projectId === 'string' ? projectId : null,
          task_or_stage_id: typeof stage === 'string' ? stage : null,
          evidence_refs: evidence,
          agent_scope: agentScope,
        });
        console.log(JSON.stringify({ ok: true, ...res }, null, 2));
        process.exit(0);
      } catch (error) {
        fail(error?.message ?? String(error));
      }
    }
    if (sub === 'list') {
      const limit = Math.max(1, Math.min(50, Number(arg('limit', 10))));
      const rows = listOpportunities(db, { limit });
      console.log(JSON.stringify({
        ok: true,
        total: rows.length,
        counts: opportunityCounts(db),
        items: rows.map((r) => ({
          id: r.id,
          type: r.type,
          summary: r.summary,
          project_id: r.project_id,
          task_or_stage_id: r.task_or_stage_id,
          status: r.status,
          evidence_refs: r.evidence_refs,
          count: r.count,
          created_at: r.created_at,
          updated_at: r.updated_at,
        })),
      }, null, 2));
      process.exit(0);
    }
    if (sub === 'done') {
      const id = String(positionals[2] ?? '').trim();
      const status = String(arg('status', 'reviewed') ?? 'reviewed');
      const res = updateOpportunityStatus(db, id, status);
      if (res.action === 'not_found') fail(`没有这个 id 的机会: ${id}`, 3);
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      process.exit(0);
    }
    fail('用法: reflect.mjs opp add|list|done');
  }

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

  // 有**待处理的反思机会**时，它优先于周期回顾。
  //
  // 为什么：机会事件说的是"什么值得回顾"（项目刚完成、遇到瓶颈），
  // 而周期回顾是泛泛的"回顾一下"。材料最鲜鲜的时候不该等到下周。
  //
  // ⚠️ 但机会**不保证**触发反思 —— 还要看是否到期（见下）。
  const opportunities = listOpportunities(db, { limit: 5 });
  const opportunity = opportunities[0] ?? null;

  if (!due && !opportunity && !dryRun) {
    console.log(JSON.stringify({
      ok: true,
      skipped: true,
      reason: 'not_due',
      last_at: new Date(lastAt).toISOString(),
      next_at: new Date(dueAt).toISOString(),
      interval_days: config.reflectionIntervalDays,
      pending_opportunities: opportunities.length,
    }, null, 2));
    process.exit(0);
  }

  const stats = await runReflection(db, config, {
    dryRun,
    opportunity,
    // ⚠️ 必须传 machine_id —— 否则**跨机防线整个失效**：
    // `loadExperiences` 用它判断"这是不是别的机器的材料"。
    // 实测（2026-12-10）：不传时 `crossMachineSkipped: 0`，
    // 别的机器的 digest（含路径）全被加载进来了。
    machine_id: machine,
    project,
  });

  // 只在**真的跑了**（不是跳过、不是失败、不是 dry-run）时推进间隔。
  //
  // ⚠️ provider 故障 / 预算耗尽 / 解析失败 ⇒ **不推进间隔**：
  // 下次还会再试。而"不需要改变"⇒ **推进间隔**（它是一次完整的反思）。
  //
  // ⚠️ dry-run 也**不推进** —— 它什么都没做（不调模型、不写库）。
  //
  // ⚠️ `invalid`（**反思结果校验失败**）也**不推进**（用户 2026-12-10 审阅第 6 条）。
  // 原来它不在排除列表里 ⇒ 一次格式没通过校验的反思被当成"完成" ⇒
  // 间隔推进了 ⇒ 下周不会再试 ⇒ 这次反思**白做了**。
  //
  // "完成"的含义是"这次反思真的得出了结论"，而不是"调用返回了"。
  const completed = stats.outcome
    && !['error', 'parse_error', 'invalid', 'provider_blocked', 'skipped', 'dry_run']
      .includes(stats.outcome);
  if (completed && !dryRun) {
    setMeta(db, LAST_AT_KEY, Date.now());
    // 用掉的那个机会标记为已处理（避免下次重复提交给模型）。
    //
    // ⚠️ "已处理"不等于"有产出" —— sufficient 也是完整结果，
    // 那个机会照样被消化掉了（否则它会一直排队）。
    if (opportunity) {
      try {
        updateOpportunityStatus(db, opportunity.id, 'reviewed');
      } catch { /* 状态更新失败不影响反思结果 */ }
    }
  }

  console.log(JSON.stringify({
    ok: stats.error ? false : true,
    dryRun,
    completed,
    opportunity: opportunity
      ? { id: opportunity.id, type: opportunity.type, summary: opportunity.summary }
      : null,
    outcome: stats.outcome,
    // dry-run 时报告**材料规模**，让人知道"将要拿什么去问模型"。
    material: stats.material ?? null,
    material_chars: stats.materialChars ?? null,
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
