#!/usr/bin/env node
/**
 * Four-arm recall comparison — the experiment the review asked for.
 *
 * > 我建议用修正后的普通 BM25 作为新的实验基线，再比较分层、关系扩展和模型规划各自的增量价值。
 *
 * Until this harness exists, every claim about "A1 helps" is an assertion.
 * This measures it, on the REAL library, with the SAME queries for every arm.
 *
 * The four arms:
 *   1. `bm25`      — corrected plain BM25, flat budget, no tiers, no graph.
 *                     This is the BASELINE. It is what recall looked like before
 *                     the sorting-inversion fix, except with the fix applied —
 *                     which is exactly the point: the baseline must be the
 *                     best version of the thing we are replacing.
 *   2. `tiered`    — + tiering (hot/warm/cold/archive) and the per-tier budget.
 *   3. `graph`     — + co-evidence graph expansion.
 *   4. `planned`   — + the model's tier plan (progressive recall).
 *
 * What it measures (per the review: "不是召回了多少记忆，而是……"):
 *   - chars        — context cost per query
 *   - rows         — how many memories were injected
 *   - kindMix      — what KIND of memory each arm injects (this is where the
 *                    arms differ meaningfully: a debugging query should get
 *                    concrete facts, a design query should get abstractions)
 *   - coverage     — did the arm find the rows a human would call relevant?
 *                    (approximated by the union of all arms as the reference set)
 *   - perQuery     — the raw picks, so a human can eyeball them
 *
 * Usage:
 *   node scripts/recall-ab.mjs                       # default query set
 *   node scripts/recall-ab.mjs --json                # machine-readable
 *   node scripts/recall-ab.mjs --queries q1,q2       # custom queries
 *   DSH_LEARNING_DB=/tmp/copy.db node scripts/recall-ab.mjs
 */
import { openStore, searchCognition, scopeVisible } from '../store/db.mjs';
import { recall } from '../recall/recall.mjs';
import { planTieredRecall } from '../recall/recall.mjs';
import { tierConfig } from '../recall/tiers.mjs';
import { config } from '../config.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

/**
 * The queries. They come from the REAL library's own content, because a
 * synthetic query set measures the wrong thing.
 */
const DEFAULT_QUERIES = [
  { tag: 'debug', q: 'compaction 失败 报错 maxTokens' },
  { tag: 'debug', q: 'SSH 端口 怎么连' },
  { tag: 'debug', q: 'gateway 401 unauthorized 怎么排查' },
  { tag: 'design', q: '我们应该如何设计压缩策略才不容易踩坑' },
  { tag: 'design', q: '怎样组织章节体例才不会前后不一致' },
  { tag: 'lookup', q: 'dsh-learning 项目路径 仓库' },
  { tag: 'lookup', q: 'Grok 网关 在哪' },
];

const SCOPES = [
  { machine: 'RainYun-c438TDGn@a12679365b7f', project: 'stock-selector-v2' },
  { machine: 'mangzhong@desktop-n0hhqn3', project: 'AI-Teaching-Assistant' },
];

const db = openStore(config.dbPath);
const wantJson = process.argv.includes('--json');
const custom = arg('queries', null);
const queries = custom
  ? String(custom).split(',').map((q) => ({ tag: 'custom', q: q.trim() }))
  : DEFAULT_QUERIES;

/**
 * ARM 1 — corrected plain BM25.
 *
 * This is the honest baseline: the SAME ranking code as the tiered arm
 * (so the sorting-inversion fix is in both), but WITHOUT tiers, WITHOUT the
 * graph, and with a FLAT budget. If this arm is as good as the tiered arm,
 * then the tiers are not earning their keep and we should know that.
 */
function bm25Arm(db, { query, machine_id, project, limit, maxChars }) {
  const hits = searchCognition(db, query, { limit: limit * 6, machine_id, project });
  const visible = hits.filter((r) => scopeVisible(r, { machine_id, project }));
  const bm25s = visible.map((h) => Number(h.score ?? 0));
  const lo = bm25s.length ? Math.min(...bm25s) : 0;
  const hi = bm25s.length ? Math.max(...bm25s) : 0;
  const span = hi - lo;

  const scored = visible.map((h) => {
    const raw = Number(h.score ?? 0);
    const relevance = span === 0 ? 1 : (hi - raw) / span;
    const conf = 0.5 + (h.confidence ?? 0.5) * 0.5;
    return { ...h, relevance, score: relevance * conf };
  }).sort((a, b) => b.score - a.score);

  const picked = [];
  let chars = 0;
  for (const row of scored) {
    if (picked.length >= limit) break;
    const line = `- [${row.kind}/${row.scope}] ${row.content}`;
    if (chars + line.length > maxChars) break;
    picked.push({ ...row, line, tier: 'flat' });
    chars += line.length + 1;
  }
  return { picked, chars, tiers: { flat: picked.length }, text: picked.map((p) => p.line).join('\n') };
}

/** Run one arm over one query. */
async function runArm(name, db, q, scope, limit, maxChars, cfg) {
  let out;
  if (name === 'bm25') {
    out = bm25Arm(db, { query: q, machine_id: scope.machine, project: scope.project, limit, maxChars });
  } else {
    let plan = null;
    if (name === 'planned') {
      const tierCounts = {};
      const rows = db.prepare(
        `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
                confidence, last_recalled_at, recall_count, created_at, updated_at,
                shadow_selected_count, injected_count, used_count, effective_count,
                last_injected_at, last_used_at
           FROM cognition WHERE status = 'active'`,
      ).all();
      const visible = rows.filter((r) => scopeVisible(r, { machine_id: scope.machine, project: scope.project }));
      // reuse the recall module's own counting to stay consistent
      const tmp = recall(db, {
        query: 'x', machine_id: scope.machine, project: scope.project, limit: 1, maxChars: 1,
      });
      void tmp;
      plan = await planTieredRecall({
        query: q,
        tierCounts: countTiers(scope),
        config,
        maxChars,
      });
    }
    out = recall(db, {
      query: q,
      machine_id: scope.machine,
      project: scope.project,
      limit,
      maxChars,
      plan,
      tierConfig: cfg,
      useGraph: name !== 'tiered',
    });
  }
  return {
    arm: name,
    chars: out.chars,
    rows: out.picked.length,
    kindMix: out.picked.reduce((acc, p) => {
      acc[p.kind] = (acc[p.kind] ?? 0) + 1;
      return acc;
    }, {}),
    tiers: out.tiers,
    picks: out.picked.map((p) => ({ id: p.id, kind: p.kind, tier: p.tier ?? null })),
    planTier: out.plan?.tier ?? null,
  };
}

function countTiers(scope) {
  const rows = db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
            confidence, last_recalled_at, recall_count, created_at, updated_at,
            shadow_selected_count, injected_count, used_count, effective_count,
            last_injected_at, last_used_at
       FROM cognition WHERE status = 'active'`,
  ).all();
  const visible = rows.filter((r) => scopeVisible(r, { machine_id: scope.machine, project: scope.project }));
  const counts = { hot: 0, warm: 0, cold: 0, archive: 0 };
  // reuse the tier module's own assignment
  const { assignTiers } = tierModule;
  for (const v of assignTiers(visible, {}).values()) counts[v.tier] = (counts[v.tier] ?? 0) + 1;
  return counts;
}

// Import lazily so the module graph stays simple.
import * as tierModule from '../recall/tiers.mjs';

const ARMS = ['bm25', 'tiered', 'graph', 'planned'];
const limit = Number(arg('limit', 5));
const maxChars = Number(arg('chars', 1000));
const cfg = tierConfig({});

const results = [];
for (const { tag, q } of queries) {
  for (const scope of SCOPES) {
    const perArm = {};
    for (const arm of ARMS) {
      perArm[arm] = await runArm(arm, db, q, scope, limit, maxChars, cfg);
    }
    // The reference set = the union of all arms (what any arm found).
    const union = new Set();
    for (const arm of ARMS) for (const p of perArm[arm].picks) union.add(p.id);
    for (const arm of ARMS) {
      perArm[arm].coverage = union.size
        ? perArm[arm].picks.filter((p) => union.has(p.id)).length / union.size
        : 0;
    }
    results.push({ tag, query: q, scope: `${scope.project}`, arms: perArm });
  }
}

// ── report ────────────────────────────────────────────────────────────────
if (wantJson) {
  console.log(JSON.stringify({ results, arms: ARMS }, null, 2));
} else {
  console.log(`\n=== 四臂对照（${config.dbPath}）===`);
  console.log(`查询 ${queries.length} 条 × 范围 ${SCOPES.length} 个；每臂 limit=${limit} chars=${maxChars}\n`);
  const totals = {};
  for (const arm of ARMS) totals[arm] = { chars: 0, rows: 0, coverage: 0, n: 0, kinds: {} };
  for (const r of results) {
    console.log(`[${r.tag}] ${r.query.slice(0, 44)}  (${r.scope})`);
    for (const arm of ARMS) {
      const a = r.arms[arm];
      const t = totals[arm];
      t.chars += a.chars; t.rows += a.rows; t.coverage += a.coverage; t.n += 1;
      for (const [k, v] of Object.entries(a.kindMix)) t.kinds[k] = (t.kinds[k] ?? 0) + v;
      const planNote = a.planTier ? ` plan=${a.planTier}` : '';
      console.log(`   ${arm.padEnd(8)} rows=${a.rows} chars=${String(a.chars).padStart(4)} `
        + `cov=${a.coverage.toFixed(2)} ${JSON.stringify(a.kindMix)}${planNote}`);
    }
    console.log('');
  }
  console.log('=== 汇总 ===');
  for (const arm of ARMS) {
    const t = totals[arm];
    console.log(`${arm.padEnd(8)} 平均 rows=${(t.rows / t.n).toFixed(2)} `
      + `chars=${Math.round(t.chars / t.n)} 覆盖=${(t.coverage / t.n).toFixed(2)} `
      + `kindMix=${JSON.stringify(t.kinds)}`);
  }
  console.log('\n注意：覆盖是"各臂并集"里的比例，只能说明**分歧**在哪里，');
  console.log('不能说明哪一臂"对"——那需要人工判定相关性（盲标）。\n');
}
