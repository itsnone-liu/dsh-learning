#!/usr/bin/env node
/**
 * 轻量版召回相关性评测（审阅意见）。
 *
 * ## 为什么是这个形态
 *
 * 审阅说："不建议专门投入大量人工建设 50 条以上的评测集。初期选择 15—25 个
 * 真实工作案例就足够发现主要问题。可以由另一个模型在不知道实验臂身份的情况下
 * 初步评价，少量有争议的案例再进行人工复核。"
 *
 * 所以：21 条真实工作案例 + **盲标**（判分模型不知道结果来自哪个臂）。
 *
 * ## 盲标怎么实现
 *
 * 判分的 prompt 里**只有查询和召回内容**，没有臂名、没有 tier、
 * 没有"这是 A1 召回的结果"这类信息。三臂的输出被**打乱顺序**后一起判，
 * 判完再映射回来。这样判分模型不可能偏向某个臂。
 *
 * ## 评分
 *
 *   2 = 命中且有用（这条记忆直接帮上忙）
 *   1 = 命中但无用（召回了，但跟问题无关，或被更好的记忆覆盖）
 *   0 = 应命中未命中（库里有能回答的记忆，但没召回）
 *
 * ## 用法
 *
 *   node scripts/eval-recall.mjs                    # 跑评测
 *   node scripts/eval-recall.mjs --json             # 机器可读
 *   node scripts/eval-recall.mjs --arm none|evolve|a1
 *   node scripts/eval-recall.mjs --no-judge         # 只列出召回，不打分
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore, searchCognition, scopeVisible } from "../store/db.mjs";
import { recall, planTieredRecall } from "../recall/recall.mjs";
import { countTiersOf } from "../recall/tiers.mjs";
import { config } from "../config.mjs";
import { complete } from "../learner/llm.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVALSET = join(HERE, "..", "docs", "recall-evalset.json");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
}

const wantJson = process.argv.includes("--json");
const noJudge = process.argv.includes("--no-judge");
const onlyArm = arg("arm", null);

const evalset = JSON.parse(readFileSync(EVALSET, "utf8"));
const db = openStore(config.dbPath);

/** 三臂。臂 a1 走分层召回，其余走普通 BM25（bm25 臂由 recall 的无 tier 配置近似）。 */
const ARMS = ["none", "evolve", "a1"];

const JUDGE_SYSTEM = [
  "You judge whether a retrieved memory is actually useful for a query.",
  "",
  "SCORING (one integer per retrieved memory):",
  "  2 = relevant and useful — it directly helps answer the query",
  "  1 = retrieved but not useful — unrelated to the query, or redundant",
  "  0 = the query was not answered by any of the retrieved memories",
  "",
  "RULES",
  "1. Judge ONLY from the query and the memories. You do not know which system",
  "   produced them; do not guess or comment on that.",
  "2. A memory is useful (2) if answering the query requires its content, or if",
  "   it gives the specific concrete detail the query asks for.",
  "3. A memory about the same topic but not needed for THIS query is 1, not 2.",
  "4. If the memories do not answer the query at all, the last entry is 0.",
  "5. Judge relevance, not style. Do not penalise terse or verbose phrasing.",
  "",
  "OUTPUT — one JSON array of integers, one per memory, plus one final integer:",
  '[2,1,0]',
].join("\n");

/** 跑一臂对一个查询，取回召回结果。 */
/**
 * 跑一臂对一个查询。
 *
 * 三臂必须是**真的不同**，否则对照没有意义（第一版三臂返回完全相同的行，
 * 因为都传了 plan: null —— 那是"假对照"）。
 *
 *   臂 none   —— 修正后的普通 BM25，扁平预算，无分层无图谱
 *   臂 evolve —— evolve 走的是它自己的检索（tier1 快照 + 工具召回），
 *                在 dsh-learning 侧**不可复现** ⇒ 这里用"分层但无模型规划"
 *                作为它的替身（evolve 的本质是"一次快照注入"，
 *                对应到这里就是"无逐回合规划"）
 *   臂 a1     —— 全套：分层 + 图谱 + **模型层规划**
 */
async function recallFor(arm, c) {
  const scopes = [
    { machine_id: "RainYun-c438TDGn@a12679365b7f", project: "stock-selector-v2" },
    { machine_id: "mangzhong@desktop-n0hhqn3", project: "AI-Teaching-Assistant" },
  ];

  // 臂 a1：模型决定这次要哪一族（这是它与其它臂的本质区别）。
  let plan = null;
  if (arm === "a1") {
    plan = await planTieredRecall({
      query: c.query,
      tierCounts: countTiersOf(db, { machine_id: scopes[0].machine_id, project: scopes[0].project }),
      config,
      maxChars: 1500,
    });
  }

  // ⚠️ 两个 scope 的结果要**合并**，不能"取结果多的那个"。
  //
  // 实测踩过：问"dsh-learning 这个仓库放在哪个路径？"，路径那条记忆在
  // stock-selector-v2 scope；而 AI-Teaching-Assistant scope 里有 3 条
  // 带 "dsh-learning" 字样的 preference（授权偏好之类）。
  // "取结果多的" ⇒ 选中了错的那个 scope ⇒ 正确的那条永远召不回，
  // 而评测会把这算成"检索失败"——**其实是评测方法的错**。
  const perScope = [];
  for (const s of scopes) {
    const out = arm === "none"
      ? plainBm25(db, { query: c.query, ...s, limit: 8, maxChars: 4000 })
      : recall(db, {
        query: c.query,
        machine_id: s.machine_id,
        project: s.project,
        limit: 8,
        maxChars: 4000,
        plan,
        // 臂 evolve（替身）：无模型规划，也不做图谱扩展。
        useGraph: arm === "a1",
      });
    perScope.push(out);
  }
  const merged = [];
  const seen = new Set();
  for (const out of perScope) {
    for (const p of out.picked) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      merged.push(p);
    }
  }
  // ⚠️ 合并之后要**重新套字符预算**。
  // 否则每个 scope 各花满 maxChars，合并后预算翻倍 ⇒ 召回行数暴涨，
  // 评测里表现为"精度暴跌"——那是评测方法的错，不是检索的错。
  const picked = [];
  let chars = 0;
  for (const p of merged) {
    if (picked.length >= 5) break;
    const cost = String(p.content).length + 1;
    if (chars + cost > 1500) break;
    picked.push(p);
    chars += cost;
  }
  return {
    picked,
    chars,
    tiers: picked.reduce((acc, p) => {
      acc[p.tier ?? "flat"] = (acc[p.tier ?? "flat"] ?? 0) + 1;
      return acc;
    }, {}),
  };
}

/**
 * 臂 none：修正后的普通 BM25（扁平预算、无分层、无图谱）。
 *
 * 这就是"基线"——用**修正后的归一化**（Phase 1 的排序反转已修），
 * 否则对照的基线是个坏基线，比出来的增量没有意义。
 */
function plainBm25(db, { query, machine_id, project, limit, maxChars }) {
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
    picked.push({ ...row, line, tier: "flat" });
    chars += line.length + 1;
  }
  return { picked, chars, tiers: { flat: picked.length } };
}

/** 收集所有 (臂, 用例, 召回内容)。 */
const observations = [];
for (const c of evalset.cases) {
  for (const arm of (onlyArm ? [onlyArm] : ARMS)) {
    const r = await recallFor(arm, c);
    observations.push({
      caseId: c.id,
      category: c.category,
      arm,
      query: c.query,
      expectKind: c.expect_kind ?? [],
      memories: r.picked.map((p) => ({
        id: p.id,
        kind: p.kind,
        content: String(p.content).slice(0, 400),
      })),
    });
  }
}

if (noJudge) {
  for (const o of observations) {
    console.log(`\n[${o.caseId}|${o.category}|${o.arm}] ${o.query}`);
    if (!o.memories.length) console.log("   (无召回)");
    for (const m of o.memories) console.log(`   [${m.kind}] ${m.content.slice(0, 90)}`);
  }
  process.exit(0);
}

// ── 盲标：打乱顺序后逐条判 ──────────────────────────────────────────
// 打乱：让判分模型看不到"臂"的分组。
const order = observations.map((_, i) => i);
for (let i = order.length - 1; i > 0; i -= 1) {
  const j = Math.floor(Math.random() * (i + 1));
  [order[i], order[j]] = [order[j], order[i]];
}

const shuffled = order.map((i) => observations[i]);

for (const o of shuffled) {
  const listing = o.memories.length
    ? o.memories.map((m, i) => `[${i}] (${m.kind}) ${m.content}`).join("\n")
    : "(no memories retrieved)";
  const prompt = [
    `Query: ${o.query}`,
    "",
    `Retrieved memories:`,
    listing,
    "",
    `Score each memory (2=useful, 1=not useful) and add a final 0 if the query was not answered.`,
    `Reply with one JSON array.`,
  ].join("\n");

  let scores = [];
  try {
    const out = await complete(
      prompt,
      // temperature 0：判分必须**可复现**。
      // 实测：temperature 默认值下，同一份输入两次判分差异可达 ±4 条
      // （21 例上 A1 的"有用命中"在 7/11/8 之间跳）⇒ 单次运行的差异
      // **分不清是机制变了还是判分噪声**。判分噪声必须先被压掉。
      { ...config.llm, model: config.llm.models?.research ?? config.llm.model, temperature: 0 },
      { system: JUDGE_SYSTEM },
    );
    const text = typeof out === "string" ? out : String(out?.text ?? "");
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start !== -1 && end > start) {
      scores = JSON.parse(text.slice(start, end + 1));
    }
  } catch (error) {
    console.error(`判分失败 case=${o.caseId}: ${error?.message ?? error}`);
  }
  o.scores = Array.isArray(scores) ? scores : [];
}

// ── 汇总 ──────────────────────────────────────────────────────────────
/** 每臂每个用例的总分：命中且有用 = 2 分。 */
const byArm = {};
for (const o of observations) {
  byArm[o.arm] ??= {};
  const useful = o.scores.filter((s) => s === 2).length;
  const noisy = o.scores.filter((s) => s === 1).length;
  const missed = o.scores.includes(0) ? 1 : 0;
  byArm[o.arm][o.caseId] = { useful, noisy, missed, n: o.memories.length };
}

console.log("\n=== 召回相关性评测（盲标）===\n");
const rows = ARMS.map((arm) => {
  const cases = byArm[arm] ?? {};
  const useful = Object.values(cases).reduce((a, c) => a + c.useful, 0);
  const noisy = Object.values(cases).reduce((a, c) => a + c.noisy, 0);
  const missed = Object.values(cases).reduce((a, c) => a + c.missed, 0);
  const recallRows = Object.values(cases).reduce((a, c) => a + c.n, 0);
  return {
    臂: arm,
    "有用命中": useful,
    "无用命中": noisy,
    "应命中未命中": missed,
    "召回行数": recallRows,
    "精度": recallRows ? (useful / recallRows).toFixed(2) : "n/a",
  };
});
console.table(rows);

// 按类别的细分
console.log("\n=== 按类别（有用命中数）===\n");
const byCat = {};
for (const o of observations) {
  byCat[o.category] ??= {};
  const c = byCat[o.category];
  c[o.arm] ??= { useful: 0, missed: 0 };
  c[o.arm].useful += o.scores.filter((s) => s === 2).length;
  if (o.scores.includes(0)) c[o.arm].missed += 1;
}
const catRows = Object.entries(byCat).map(([cat, arms]) => ({
  类别: cat,
  ...Object.fromEntries(ARMS.map((a) => [a, `${arms[a]?.useful ?? 0}有用/${arms[a]?.missed ?? 0}漏`]))
}));
console.table(catRows);

if (wantJson) {
  writeFileSync(
    join(HERE, "..", "docs", "recall-eval-last.json"),
    JSON.stringify({ at: new Date().toISOString(), rows, catRows, observations }, null, 2),
  );
}

console.log("\n注意：这是**相关性**评测（工程诊断），不是任务结果评测。");
console.log("审阅说：'一条记忆看起来相关，却没有改善实际工作，其价值可能很有限'。");
console.log("真正的验收是任务完成率、重复错误次数、总 token —— 那需要 agent 侧试点。\n");
