#!/usr/bin/env node
/**
 * CLI: tiered recall — what an agent actually asks for.
 *
 * This is the **injection surface** for A1. Until it exists, the tiered recall
 * only ever ran inside the nightly's shadow pass, where nothing could use it.
 * This command is the seam: an agent (or a human) asks a question in a scope
 * and gets back the memory that tiering says is worth injecting.
 *
 *   node cli/recall.mjs "查询文本" [--project p] [--machine m] [--json]
 *   node cli/recall.mjs --plan-only "查询文本"      # 只问模型要哪一族
 *
 * Flags:
 *   --project      the project scope (defaults to every project on this machine)
 *   --machine      the machine id (defaults to this machine)
 *   --limit        max rows (default: config.recallTokens)
 *   --chars        char ceiling (default: config.recallMaxChars)
 *   --plan         ask the model which tier to pull (OFF by default, see below)
 *   --json         machine-readable output
 *
 * ## 模型层规划默认**关闭**（2026-12-10 用户评审 P1 第 4 条）
 *
 * 方案 §3.4 说"初始召回优先采用本地检索"。而规划模型不是免费的：
 * 一次 ~3s 墙钟 + 一次模型调用，且跟 observe/research 抢同一份配额
 * （docs/14 §3.8：20 次规划把 nightly 从 132s 拉到 201s）。
 * 实测（docs/14 §6）分层规划的增量**未稳定超过修正后的 BM25 基线**。
 *
 * 需要时用 `--plan` 显式开。`--plan-only` 仍只看计划。
 */
import { config } from '../config.mjs';
import { openStore } from '../store/db.mjs';
import { machineId } from '../collector/collect.mjs';
import { recall, planTieredRecall } from '../recall/recall.mjs';
import { countTiersOf } from '../recall/tiers.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const query = process.argv.slice(2).filter((a) => !a.startsWith('--')
  && !['--project', '--machine', '--limit', '--chars'].includes(process.argv[process.argv.indexOf(a) - 1]))
  .join(' ')
  .trim();

if (!query) {
  console.error('usage: node cli/recall.mjs "查询文本" [--project p] [--machine m] [--json] [--plan]');
  process.exit(64);
}

const machine = String(arg('machine', machineId()));
const project = arg('project', null);
const limit = Number(arg('limit', config.recallTokens));
const maxChars = Number(arg('chars', config.recallMaxChars));
const wantJson = process.argv.includes('--json');
const planOnly = process.argv.includes('--plan-only');
// 2026-12-10（用户评审 P1 第 4 条）：**默认不做模型层规划**。
//
// 方案 §3.4："初始召回优先采用本地检索。主动召回时，主 Agent 已经表达
// 查询意图，默认不再额外调用规划模型。"
//
// 规划模型不是免费的：一次 ~3s 墙钟 + 一次模型调用，且它跟 observe/research
// 抢同一份配额（docs/14 §3.8 实测：20 次规划把 nightly 从 132s 拉到 201s）。
// 而实测（docs/14 §6）分层规划的增量**未稳定超过修正后的 BM25 基线**。
//
// 需要时用 `--plan` 显式开（复杂检索的按需增强），`--plan-only` 仍只看计划。
const usePlan = process.argv.includes('--plan');
const noPlan = !usePlan;

// Not readonly: openStore only runs the column migrations when it can write,
// and the usage-count columns (shadow/injected/used/effective) are needed by
// the tiering. A read-only open on an un-migrated library would crash.
const db = openStore(config.dbPath);

// The tier plan needs to know what the store holds in this scope.
const tierCounts = countTiersOf(db, { machine_id: machine, project });

let plan = null;
if (!noPlan) {
  plan = await planTieredRecall({
    query,
    tierCounts,
    config,
    defaultChars: maxChars,
    maxChars,
  });
}

if (planOnly) {
  const out = { query, plan, tierCounts };
  console.log(wantJson ? JSON.stringify(out, null, 2) : formatPlan(out));
  process.exit(0);
}

const result = recall(db, {
  query,
  machine_id: machine,
  project,
  limit,
  maxChars: plan?.chars || maxChars,
  plan,
});

if (wantJson) {
  console.log(JSON.stringify({
    query,
    machine,
    project,
    plan,
    tierCounts,
    tiers: result.tiers,
    tierChars: result.tierChars,
    chars: result.chars,
    graphExpanded: result.graphExpanded,
    planFallback: result.planFallback ?? false,
    picked: result.picked.map((p) => ({
      id: p.id, kind: p.kind, scope: p.scope, tier: p.tier,
      confidence: p.confidence, content: p.content,
      graphShared: p.graphShared ?? null,
      archiveSampled: p.archiveSampled ?? false,
    })),
  }, null, 2));
} else {
  console.log(formatText(result, plan, tierCounts));
}

function formatPlan(o) {
  const lines = [`tier plan: ${o.plan.tier} (${o.plan.chars} chars) — ${o.plan.why} [${o.plan.source}]`];
  lines.push(`store: ${Object.entries(o.tierCounts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  return lines.join('\n');
}

function formatText(r, p, tc) {
  const lines = [];
  if (p) lines.push(`— tier: ${p.tier} (${p.chars} chars) ${p.why} [${p.source}]`);
  lines.push(`— store: ${Object.entries(tc).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  lines.push('');
  if (!r.picked.length) {
    lines.push('(no memory matched)');
    return lines.join('\n');
  }
  for (const row of r.picked) {
    const tag = row.graphShared ? ` +${row.graphShared} co-evidence` : (row.archiveSampled ? ' (archive)' : '');
    lines.push(`[${row.tier}/${row.kind}]${tag} ${row.content}`);
  }
  lines.push('');
  lines.push(`— ${r.picked.length} rows, ${r.chars} chars, tiers ${JSON.stringify(r.tiers)}`);
  return lines.join('\n');
}
