#!/usr/bin/env node
/**
 * A1 acceptance check — runs against the REAL library, not a fixture.
 *
 * A1's whole claim is that tiering + graph + progressive recall work on the
 * actual data. A unit test on a fixture proves the code does what it says;
 * it does NOT prove the mechanism helps on 36 real cognitions with 3
 * abstractions, 14 empty objectives and a session hub in the graph.
 *
 * So this script asserts the five deliverables against the production DB:
 *   ① tiering (hot/warm/cold/archive)
 *   ② abstract protection
 *   ③ graph-assisted recall
 *   ④ model-driven progressive recall
 *   ⑤ the plan actually changes the outcome
 *
 * Usage:
 *   node scripts/verify-a1.mjs                       # production DB
 *   DSH_LEARNING_DB=/tmp/copy.db node scripts/verify-a1.mjs
 *
 * Exit code 0 = all checks pass, 1 = at least one failed.
 */
import { openStore } from '../store/db.mjs';
import { recall, planTieredRecall } from '../recall/recall.mjs';
import { countTiersOf, assignTiers } from '../recall/tiers.mjs';
import { buildCoEvidenceGraph } from '../recall/graph.mjs';
import { config } from '../config.mjs';

// NOT readonly: openStore only runs the column migrations when it can write.
// A read-only open on a library that predates the usage-count columns would
// fail with "no such column: shadow_selected_count" — and running the
// migration is part of what this script should be checking.
const db = openStore(config.dbPath);

// The scopes present in the real library.
const SCOPES = [
  { machine: 'RainYun-c438TDGn@a12679365b7f', project: 'stock-selector-v2' },
  { machine: 'mangzhong@desktop-n0hhqn3', project: 'AI-Teaching-Assistant' },
];

let failures = 0;
const ok = (cond, msg) => {
  console.log((cond ? '  PASS ' : '  FAIL ') + msg);
  if (!cond) failures += 1;
};

console.log(`\n=== A1 acceptance — ${config.dbPath} ===`);

// ── ① tiering ────────────────────────────────────────────────────────────
console.log('\n=== ① 记忆分层（热/温/冷/档案）===');
const scope = SCOPES[0];
const counts = countTiersOf(db, { machine_id: scope.machine, project: scope.project });
console.log('  tier 分布:', JSON.stringify(counts));
ok(counts.archive > 0, 'archive 层非空（抽象认知被识别）');
ok((counts.hot + counts.warm + counts.cold) > 0, '具体事实分了 hot/warm/cold');

// ── ② abstract protection ───────────────────────────────────────────────
console.log('\n=== ② 抽象认知保护 ===');
const ws = db.prepare(
  `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
          confidence, last_recalled_at, recall_count, created_at, updated_at,
            shadow_selected_count, injected_count, used_count, effective_count,
            last_injected_at, last_used_at
     FROM cognition WHERE status = 'active'`,
).all();
const tiers = assignTiers(ws, {});
const abstracts = [...tiers.entries()].filter(([, v]) => v.tier === 'archive');
ok(abstracts.length > 0, `抽象行存在（${abstracts.length} 条）`);
ok(abstracts.every(([, v]) => v.reasons.some((r) => r.startsWith('abstract_kind'))),
  '落档理由是"抽象类型"，不是频次');

// ── ③ graph ─────────────────────────────────────────────────────────────
console.log('\n=== ③ 关系图谱辅助召回 ===');
const vis = ws.filter((r) => r.scope === 'user'
  || (r.machine_id === scope.machine && (r.project === scope.project || r.project === '*')));
const { edges } = buildCoEvidenceGraph(vis);
const strong = edges.filter((e) => e.strength === 'strong').length;
console.log(`  共现证据边: ${edges.length}（强 ${strong} / 弱 ${edges.length - strong}）`);
ok(edges.length > 0, '图谱有边（不是空表）');
ok(strong > 0, '有强边（同一确切时刻），不只是"同一会话"');

// ── ④ model-driven progressive recall ───────────────────────────────────
console.log('\n=== ④ 模型驱动的渐进召回 ===');
const debugPlan = await planTieredRecall({
  query: 'compaction 失败 报错 maxTokens', tierCounts: counts, config, maxChars: 1000,
});
const designPlan = await planTieredRecall({
  query: '我们应该如何设计压缩策略才不容易踩坑', tierCounts: counts, config, maxChars: 1000,
});
console.log(`  排障: ${debugPlan.tier} (${debugPlan.chars}) [${debugPlan.source}]`);
console.log(`  设计: ${designPlan.tier} (${designPlan.chars}) [${designPlan.source}]`);
ok(debugPlan.source === 'model' && designPlan.source === 'model',
  '两个请求都拿到的是模型自己的判断');
ok(debugPlan.tier !== designPlan.tier, '模型对"排障"和"设计"给出了不同的族');

// ── ⑤ the plan changes the outcome ──────────────────────────────────────
console.log('\n=== ⑤ 接入召回主流程 ===');

// (a) 排障请求：抽象记忆**不该**被注入（审阅：抽象的相关性无法用词面证明）
const debugWith = recall(db, {
  query: 'compaction 失败 报错 maxTokens',
  machine_id: scope.machine, project: scope.project,
  limit: 5, maxChars: 1000, plan: debugPlan,
});
const debugWithout = recall(db, {
  query: 'compaction 失败 报错 maxTokens',
  machine_id: scope.machine, project: scope.project,
  limit: 5, maxChars: 1000,
});
console.log('  排障·有计划:', debugWith.tiers, debugWith.picked.map((p) => p.kind).join(','));
console.log('  排障·无计划:', debugWithout.tiers, debugWithout.picked.map((p) => p.kind).join(','));
ok(debugWith.picked.length > 0 && debugWithout.picked.length > 0, '两条路径都有产出');
ok(debugWith.picked.every((p) => p.kind !== 'insight'),
  '排障回合不该被抽象认知挤占');

// (b) 设计请求：模型点名要 archive ⇒ 抽象记忆必须能进来。
//     这是"计划真的改变了结果"（不是空操作）的证据。
const designWith = recall(db, {
  query: '我们应该如何设计压缩策略才不容易踩坑',
  machine_id: scope.machine, project: scope.project,
  limit: 5, maxChars: 1000, plan: designPlan,
});
const designWithout = recall(db, {
  query: '我们应该如何设计压缩策略才不容易踩坑',
  machine_id: scope.machine, project: scope.project,
  limit: 5, maxChars: 1000,
});
console.log('  设计·有计划:', designWith.tiers, designWith.picked.map((p) => p.kind).join(','));
console.log('  设计·无计划:', designWithout.tiers, designWithout.picked.map((p) => p.kind).join(','));
ok(designWith.picked.some((p) => p.kind === 'insight'),
  '模型点名要 archive 时抽象记忆必须能进来');
ok(JSON.stringify(designWith.picked.map((p) => p.kind))
  !== JSON.stringify(designWithout.picked.map((p) => p.kind)),
  '计划确实改变了召回结果（不是空操作）');
ok(debugWith.picked.every((p) => p.kind !== 'insight'),
  '排障回合不再被抽象认知挤占');

console.log(failures === 0 ? '\n全部通过。\n' : `\n${failures} 项失败。\n`);
process.exit(failures === 0 ? 0 : 1);
