/**
 * 认知重构触发器：张力聚集 → **模型判断** → 走 framework 产出通路。
 *
 * 2026-12-08。移植自 CI 侧 `ci/v3/reconstruct.py`（那边先落地）。
 *
 * ## 分工（用户定的原则：程序提供事实，模型决定）
 *
 * | 层 | 归属 |
 * |---|---|
 * | 程序提供**事实**（张力边、未消解张力、认知内容、数据可用性） | 确定性 |
 * | 模型**判断**（这是否值得做一次体系级重构？往哪个方向？） | 模型 |
 * | 程序**校验**（资源/引用合法）并记录选择与理由 | 确定性 |
 *
 * ## 触发信号不是硬编码门槛
 *
 * "这些不是硬编码的触发词，也不是必须满足多少次失败才能启动的门槛，
 * 而是供 Agent 自主判断是否值得开展认知重构的依据。"
 *
 * 所以这里只**提供事实**，由模型决定做不做、往哪走。
 *
 * ## dsl 侧的特殊情况
 *
 * 实测（2026-12-08）：dsl 当前**没有张力信号**（76...rl张力为零是**真实结论**不是缺陷——
 * 触发器要能处理"暂时没有张力"这种情况：此时模型看到的是"张力为空"，
 * 它可以选择"不必重构"，或者基于**其他**信号（如反复出现的失败结构）
 * 主动提出重构方向——这恰恰是讨论里说的"一个重大现象就足以推动认知突破"。
 */


import { tokenizeBigram, jaccard } from '../lib/bigram.mjs';
import { ORIGINS, DEFAULT_ORIGIN } from './parse.mjs';
import { withProvider, complete } from './llm.mjs';
import { makeTools } from './research.mjs';

// 材料规模上限——不是"筛选阈值",是"给模型看多少"的预算。
// 真正的筛选由模型做。
const MAX_EXPERIENCES = 12;
const MAX_COGNITIONS = 24;
const MAX_COMPARE = 12;
const MAX_TROUBLES = 12;
const MAX_LEADS = 12;
import { randomUUID } from 'node:crypto';
import { listNotes, recordTrail, recordStage } from '../store/db.mjs';
// ⚠️ 2026-12-10（用户审阅 §5-3）：框架落库走**标准写入路径**。
//
// 原来这里是裸 INSERT ⇒ 绕过了 `insertCognition` 里的 `indexCognition`
// ⇒ **FTS 索引里没有这条框架** ⇒ 它永远搜不到（存了等于没存）。
//
// `curate.mjs` 不导入本模块 ⇒ 没有循环依赖。
import { applyCandidate } from './curate.mjs';

/**
 * 程序提供的**事实**：张力、未消解张力、认知内容、主题聚集。
 *
 * 不排序、不打分——判断权在模型。这里只保证信息**准确且可复算**。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{tension_count: number, clusters: Array, cognition_count: number}}
 */
export function gatherFacts(db, { experiences = null, troubles = null } = {}) {
  // 2026-12-08 按审阅意见重构：材料组织改成四类（全量，不只张力）。
  //
  // 审阅批评（成立）：原来只返回 {tension_count, clusters, cognition_count}——
  // 张力为 0 时模型只知道"有 N 条认知"，**看不到任何内容**，没有材料就不可能
  // 自主发现重构信号。而且单个张力（未聚集）被直接丢弃。
  //
  // 现在返回：
  //   experiences —— 实践经历（反复遇到的问题、成功与失败）
  //   cognitions —— 现有认知（已形成的概念、方法及框架）
  //   troubles   —— 体系性难题（长期未解决的矛盾与瓶颈）
  //   compare    —— 值得比较的认知对（**是否矛盾由模型判断**）
  //
  // **不排序、不打分**——判断权在模型。

  const rows = db.prepare(
    "SELECT src_id, dst_id, weight, note, found_at FROM cognition_rel " +
    "WHERE relation = 'compare' AND resolved_at IS NULL",
  ).all();

  const compare = [];
  for (const r of rows) {
    const a = db.prepare("SELECT id, kind, content, counterexamples FROM cognition WHERE id = ?").get(r.src_id);
    const b = db.prepare("SELECT id, kind, content, counterexamples FROM cognition WHERE id = ?").get(r.dst_id);
    if (!a || !b) continue;
    compare.push({
      src: a.id, dst: b.id, src_kind: a.kind, dst_kind: b.kind,
      src_content: a.content, dst_content: b.content,
      weight: r.weight, note: r.note || '',
    });
  }

  // 主题聚类：按题面主题词（与 CI 侧 theme_of 同构）
  const topics = new Map();
  for (const t of compare) {
    const key = themeOf(t.src_content).slice(0, 12) || '其他';
    if (!topics.has(key)) topics.set(key, []);
    topics.get(key).push(t);
  }
  const clusters = [...topics.entries()]
    .filter(([, v]) => v.length >= 2)
    .map(([topic, v]) => ({ topic, count: v.length, compare: v }))
    .sort((a, b) => b.count - a.count);

  // 现有认知——按题面主题分组，让模型看到"同一道题下有哪些不同的说法"
  const cogRows = db.prepare(
    "SELECT id, kind, content, counterexamples, status FROM cognition " +
    "WHERE status IN ('active','candidate')",
  ).all();
  const byTopic = new Map();
  for (const r of cogRows) {
    const key = themeOf(r.content).slice(0, 12) || '其他';
    if (!byTopic.has(key)) byTopic.set(key, []);
    byTopic.get(key).push({
      id: r.id, kind: r.kind, content: r.content,
      counterexamples: r.counterexamples || '', status: r.status,
    });
  }
  const cognitions = [];
  for (const items of byTopic.values()) cognitions.push(...items.slice(0, 3));

  // 体系性难题：来自失败且**有失败原因**的 episode——
  // 那是"现实问题与现有认知体系的矛盾"，比认知节点之间的矛盾更接近创新机制。
  let troubleRows = [];
  try {
    troubleRows = db.prepare(
      "SELECT episode_id, objective, result, signal FROM episode " +
      "WHERE outcome = 'failed' AND signal = 'turn_end:error' " +
      "ORDER BY started_at DESC LIMIT ?",
    ).all(MAX_TROUBLES).map((r) => ({
      episode: r.episode_id,
      // 这些字段名与 CI 侧 problems 表同构，让两个系统的提示词材料可对照。
      question: String(r.objective ?? '').slice(0, 220),
      contradiction: String(r.result ?? '').slice(0, 260),
      signal: r.signal ?? '',
    }));
  } catch {
    troubleRows = [];
  }

  return {
    compare_count: compare.length,
    compare: compare.slice(0, MAX_COMPARE),
    clusters,
    cognition_count: cogRows.length,
    cognitions: cognitions.slice(0, MAX_COGNITIONS),
    experiences: (experiences ?? []).slice(0, MAX_EXPERIENCES),
    troubles: (troubles ?? troubleRows).slice(0, MAX_TROUBLES),
    // 2026-12-10（方案 §5-2）：**认知线索是重构最直接的原料**。
    //
    // 线索就是"我在正常工作里形成的联想/矛盾感/框架解释不足"——它说的正是
    // "现有认知体系解释不了这件事"。而 troubles（失败 episode）只是失败，
    // 不一定是**认知**上的瓶颈；线索是。
    //
    // 只给 pending：已合并/已升级/已暂缓的线索不是新材料。
    leads: listNotes(db, { limit: MAX_LEADS, statuses: ['pending'] }).map((n) => ({
      id: n.id,
      question: n.question,
      thought: String(n.content ?? '').slice(0, 300),
      may_relate_to: (n.related_refs ?? []).slice(0, 5),
    })),
  };
}

/**
 * 题面主题——与 CI 侧 `theme_of` **同一套定义**。
 *
 * 剥掉版本标记与引号装饰，取第一句（第一个句号/冒号/括号之前）的前若干字。
 *
 * @param {string} content
 * @returns {string}
 */
export function themeOf(content) {  let s = String(content ?? '').replace(/[（(]v\d+[）)]/g, '');
  s = String(s).split(/[。；;：:\n]/)[0] ?? '';
  s = s.trim().replace(/^[「」『』"'“”]+|[「」『』"'“”]+$/g, '');
  return s.slice(0, 40);
}

export { tokenizeBigram, jaccard };

/**
 * 截断文本（研究循环留痕用）。
 *
 * ⚠️ 2026-12-10：留痕功能是这轮加的（用户审阅 §5-3"保存重构研究实际获取的新证据"），
 * 而 `clip` 之前只存在于 research.mjs —— 这里直接用会 ReferenceError。
 */
const clip = (s, n) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

/**
 * 从工具结果文本里摘出 episode id。
 *
 * 工具结果形如 `[sess-abc#t12] (project/ok) ...` —— episode id 是
 * `sessionId#tN`。正则要能认出它，且不把 `sessionId:seq` 形式误当 episode id
 * （后者是事件序号，不是 episode）。
 */
export function episodeIdsIn(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/\[([\w.-]+#t\d+)\]/g)) out.push(m[1]);
  return out;
}


export const RECONSTRUCTION_PROMPT = `你是一个在长期工作中积累了大量认知的 Agent。
现在有一个关键问题要你判断：

# 一、现实材料

## 前一阶段的研究意图（如果有，说明这次研究要继续深挖什么）
{intent}

## 实践经历（反复遇到的问题、成功与失败）
{experiences}

## 现有认知（已经形成的概念、方法及框架）
{cognitions}

## 体系性难题（长期未解决的矛盾与瓶颈）
{troubles}

## 认知线索（这个 Agent 在**正常工作**中记下的联想、矛盾感、"现有框架解释不足"）
{leads}

## 值得比较的认知对（程序按结构关系筛出的候选，**是否真矛盾由你判断**）
{compare}

# 二、你的任务

先判断：**现在是否需要一次"抽象/重构"？**

判据（是判断依据，不是清单，也不是必须满足多少次失败才能启动的门槛）：
- 已有方法经过多次改进，仍然无法解决根本问题
- 不同问题反复出现相似的失败结构
- 已有认知之间产生无法消解的矛盾
- 局部解决方案越来越多，但整个体系越来越复杂
- 现有理论能够描述现象，却不能解释现象
- 出现具有较高价值、但原有体系无法处理的新问题

**这些不是硬编码的触发词**，而是供你自主判断是否值得开展认知重构的依据。
有时一个新的重大现象就足以推动认知突破，不必机械等待大量经历。

**"值得比较的认知对"只是程序按结构关系筛出的候选**——它们**不保证**彼此矛盾。
是否存在真正的矛盾，由你判断。

**认知线索同样只是线索。** 它记录的是"这个 Agent 在正常工作里想到过什么"，
可能是真洞察，也可能只是当时的错觉。它值得看，是因为它**指向了某个问题**，
不是因为它已经成立。把线索当成结论来重构，是最常见的误用。

**张力只是其中一种信号，不是主要入口。** 真正要面对的是
**现实问题与现有认知体系之间的矛盾**。

# 三、输出（只输出一个 JSON 对象，不要别的）

如果**不需要**重构：
{{"should_reconstruct": false, "reason": "为什么现在不必重构"}}

如果**需要**：
{{
  "should_reconstruct": true,
  "trouble": "触发判断的那个现实问题（用一句话说清）",
  "direction": "新的理解方向是什么",
  "reason": "为什么值得/不值得",
  "borrowed_from": "你借用了哪个领域的什么结构（不是换个说法，是真的结构）",
  "new_question": "当前体系推不出的新问题（必填）",
  "how_to_check": "怎么检验它（必填；可以用现有数据，也可以说明什么新数据）",
  "origin": "这个方向是怎么来的：induction（从我们的经历归纳出来的）| analogy（借了别的领域的结构）| external（来自外部资料）",
  "needs_new_data": false,
  "data_need": "若现有数据不够，需要什么数据来源"
}}

关于 "origin"：**框架不等于类比**。如果你实际上没有借用别的领域的结构，
origin 就是 "induction"，哪怕产出的是一条框架。反过来也一样——
借了别的领域的结构但产出的是方法论，那 origin 是 "analogy"。
"borrowed_from" 为空时，origin 应该是 "induction"。

`;

export function buildPrompt(facts) {
  const fmt = (items, limit = 12) => {
    if (!items || !items.length) return '（无）';
    return items.slice(0, limit).map((x) => '- ' + JSON.stringify(x)).join('\n');
  };
  return RECONSTRUCTION_PROMPT
    .replace('{experiences}', fmt(facts.experiences))
    .replace('{cognitions}', fmt(facts.cognitions))
    .replace('{troubles}', fmt(facts.troubles))
    .replace('{leads}', fmt(facts.leads))
    .replace('{intent}', fmt(facts.intent ? [facts.intent] : []))
    .replace('{compare}', fmt(facts.compare));
}

export function parseProposal(raw) {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(raw.slice(start, end + 1));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}


/**
 * 校验模型的提案。
 *
 * 与 CI 侧 `validate_proposal` **同一套判据**：
 *   - should_reconstruct 为 true 时，new_question 与 how_to_check **必填**
 *     （说不出新问题、也检验不了的框架，只是听起来深刻）
 *   - borrowed_from 必填（重构必须说明借自哪里，否则无法追溯）
 *
 * @param {object} proposal
 * @returns {string[]} 问题列表；空数组表示通过
 */
export function validateProposal(proposal) {
  const problems = [];
  if (!proposal || typeof proposal !== 'object') return ['提案不是对象'];
  if (proposal.should_reconstruct !== true) {
    if (typeof proposal.reason !== 'string' || !proposal.reason.trim()) {
      problems.push('不重构也要给出理由');
    }
    return problems;
  }
  for (const field of ['direction', 'borrowed_from', 'new_question', 'how_to_check']) {
    if (typeof proposal[field] !== 'string' || !proposal[field].trim()) {
      problems.push(`缺 ${field}`);
    }
  }
  return problems;
}


/**
 * 把重构提案写成一个**可判定的认知主张**。
 *
 * 与 CI 侧 `framework_claim` **同一套写法**——强制带上"借自哪里"与
 * "推出什么问题"。没有这两样的重构产物不成立（讨论里的硬判据）。
 *
 * @param {object} proposal
 * @returns {string}
 */
export function frameworkClaim(proposal) {
  if (!proposal?.direction) return '';
  let claim = String(proposal.direction).trim();
  if (proposal.borrowed_from) claim += `（借自 ${String(proposal.borrowed_from).trim()}）`;
  if (proposal.new_question) claim += `；由此推出新问题：${String(proposal.new_question).trim()}`;
  return claim;
}

/**
 * 边界——framework 必须说明它怎么被检验。
 * @param {object} proposal
 * @returns {string}
 */
export function frameworkBoundary(proposal) {
  if (proposal?.how_to_check) return `检验方式：${String(proposal.how_to_check).trim()}`;
  return '';
}

/**
 * 把重构产出落成一条 candidate 的 `framework` 认知。
 *
 * ⚠️ **只能是 candidate**：重构产出的是"一个可能很有价值的新视角"，
 * 不是已确立的认知。它要靠新研究（新证据）才能升 active。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} proposal
 * @param {{evidenceRefs?: string[], confidence?: number}} [opts]
 * @returns {{action: string, id?: string, status?: string, reason?: string, claim?: string}}
 */
export function persistFramework(db, proposal, opts = {}) {
  const claim = frameworkClaim(proposal);
  if (!claim) return { action: 'rejected', reason: 'no_direction' };
  if (!proposal.new_question) return { action: 'rejected', reason: 'no_new_question' };
  // 没有检验方式的框架只是听起来深刻——"一个新概念……如果它能够推导出
  // 原来没有想到的问题、关系和解决路径，才真正具有认知价值"。
  // 推导出来还得**能检验**。
  if (!proposal.how_to_check) return { action: 'rejected', reason: 'no_how_to_check' };

  // 2026-12-09（审阅意见）：origin **不能硬编码成 'analogy'**。
  //
  // 原来的写死等于说"框架天然是类比重构的产物"——这正是 2026-12-07
  // 已经推翻的那条错误对应（"类比和归纳是认知形成的**方式**，方法论和框架
  // 是认知形成的**结果**，两者应独立"）。一个纯归纳出来的框架也是框架。
  //
  // 所以：origin 由**模型自己声明**；没声明就默认 induction（我们的经历
  // 归纳而来），而不是"框架必然是类比"。
  const declared = String(proposal.origin ?? '').trim().toLowerCase();
  const origin = ORIGINS.has(declared) ? declared : DEFAULT_ORIGIN;

  // ⚠️ 2026-12-10（用户审阅 §5-3）：**走标准写入路径**。
  //
  // 原来这里是**裸 INSERT** ⇒ 两个问题：
  //   ① **绕过了 FTS 索引**（`insertCognition` 里才有 `indexCognition`）
  //      ⇒ 这条框架**永远搜不到** —— 存了等于没存。
  //      （这正是我们以前踩过的"绕过标准写入接口导致 FTS 失效"。）
  //   ② scope 写死 'project'，machine/project 从 **proposal** 取
  //      —— 而 proposal 里根本没有这两个字段 ⇒ 永远是 NULL + project 级。
  //
  // 现在走 `applyCandidate`（标准闸门）：同一套去重/证据/作用域规则，
  // 而且 FTS 索引自动同步。
  //
  // ⚠️ framework 的闸门仍然是 candidate（`initialStatus` 里
  // `framework_pending_validation`），所以"只能是 candidate"这个硬判据不变。
  // ⚠️ 证据来源有**两处**，都要读：
  //   - `opts.evidenceRefs` —— 调用方给的（研究循环查到的 episode id）
  //   - `proposal.evidence` —— **模型自己声明的**（它在提案里列的证据）
  // 原来只读 opts ⇒ 模型给的证据被丢掉了。
  const evidence = [
    ...(opts.evidenceRefs ?? []),
    ...(Array.isArray(proposal.evidence) ? proposal.evidence : []),
  ].map(String).filter(Boolean);
  const candidate = {
    kind: 'framework',
    scope: opts.scope ?? 'machine',
    confidence: opts.confidence ?? 0.5,
    content: claim,
    evidence,
    origin,
    new_question: String(proposal.new_question).slice(0, 400),
    boundary: frameworkBoundary(proposal) || null,
    counterexample: proposal.borrowed_from
      ? `借自：${String(proposal.borrowed_from).slice(0, 200)}`
      : null,
  };
  // ⚠️ 证据闸门：`applyCandidate` 拒绝**没有证据**的候选。
  //
  // 框架的证据从哪来？研究循环实际查到的 episode id（`opts.evidenceRefs`）。
  // 没有证据的框架 = "听起来深刻的猜测" ⇒ 不该进认知库。
  //
  // 这正是"标准写入路径"的价值：绕过去的话这条约束就失效了。
  if (!candidate.evidence.length) {
    recordStage(db, { stage: 'reflect', signal: 'framework:no_evidence', value: 0 });
    return { action: 'rejected', reason: 'no_evidence', claim, origin };
  }
  const applied = applyCandidate(db, candidate, {
    machine_id: opts.machine_id ?? null,
    project: opts.project ?? null,
    episode_id: null,
  });
  return {
    action: applied.action,
    id: applied.id ?? null,
    status: applied.status ?? 'candidate',
    reason: applied.reason,
    claim,
    origin,
  };
}


/**
 * 用**任务专属 provider** 调用模型（认知重构 → llmapi/gemini-4-neon）。
 *
 * provider 不可用时自动降级到主 provider，并**把降级原因记在返回值里**——
 * 不能静默地用弱模型做抽象，那等于假装做了重构。
 *
 * @param {object} cfg llm 配置
 * @param {string} prompt
 * @returns {Promise<{text: string, provider: string, degraded: boolean, reason?: string}>}
 */
export async function askWithProvider(cfg, prompt) {
  const { cfg: useCfg, provider, degraded, reason } = withProvider(cfg, 'reconstruct');
  const res = await complete(prompt, useCfg);
  return { text: res.text, provider, degraded, reason, usage: res.usage, model: res.model };
}


/**
 * 认知重构的**研究循环**（2026-12-08）。
 *
 * ## 为什么不是一次提示词调用
 *
 * 审阅意见（成立）：原来"提供材料 → 模型一次性判断 → 返回 JSON → 存 candidate"，
 * 只能验证模型能不能提出一个有意思的新视角，**距离真正的重构还有明显差距**。
 *
 * 真实案例（Alpha 提出的模拟重构）：
 *   借用需求弹性与冲激响应概念，研究承接强度对价格的敏感度函数形状。
 * 这个方向确实有意思，但接下来还应该允许它继续研究：
 *   - 需求弹性的**理论前提**是什么？股票市场与商品市场的关系结构异同？
 *   - 控制论中的冲激响应是否更适合解释资金行为？
 *   - 这些概念能不能共同形成一种新的市场认知？
 *
 * ⇒ 重构必须能**自主查询、联想、否定、修订**，而不是一次成型。
 *
 * ## 复用 Researcher 的形状
 *
 * 与 `researchSeed` 同构：若干轮"计划 → 工具调用 → 计划"，
 * 最后一轮强制结论。差别只在：
 *   - 工具是**读**的（ep.search / cog.search / ep.get / sess.digest …）
 *   - 结论是**重构提案**而不是认知条目
 *   - 模型用 **reconstruct provider**（默认 llmapi/gemini-4-neon）
 */

const RECON_SYSTEM = `你是一个在长期工作中积累了大量认知的 Agent，正在考虑是否要做一次"认知重构"。

重构 = 跳出现在对这类问题的理解框架，换一个角度重新理解，
可能借用其他领域的结构（数学、物理、经济学、控制论、信号处理、生物学……）。

你的工具都是**只读**的：可以查过去的经历、已存的认知、反复出现的模式。
用它们来：
  - 找到你还没看到的**具体经历**（不要凭空设想）
  - 找到与你的新想法**冲突**的已有认知（主动找反例）
  - 确认你借来的结构在**什么前提下**成立、在**哪里失效**

不要只做一次判断就收工。如果你的新视角还很薄，去查、去问、去否定它。`;

/**
 * 跑一次重构研究循环。
 *
 * @param {object} db
 * @param {object} cfg 完整配置（含 cfg.llm）
 * @param {object} facts gatherFacts() 的结果
 * @param {object} opts
 * @param {number} [opts.rounds=3] 计划轮数（之后还有 1 轮强制结论）
 * @param {number} [opts.callsPerSeed=6] 模型调用预算
 * @param {boolean} [opts.dryRun=false]
 * @returns {Promise<object>} 统计 + 提案
 */
export async function researchReconstruction(db, cfg, facts, opts = {}) {
  // completeFn 可注入——与 researchSeed 同样的形状，便于测试与换 provider。
  const completeFn = opts.completeFn ?? complete;
  const rounds = opts.rounds ?? cfg.reconstructRounds ?? 3;
  const callsPerSeed = opts.callsPerSeed ?? cfg.reconstructCalls ?? 6;
  const evidenceChars = opts.evidenceChars ?? cfg.researchEvidenceChars ?? 6000;
  const tools = makeTools(db, { maxChars: evidenceChars });

  const llmCfg = cfg.llm ?? cfg;
  const { cfg: useCfg, provider, degraded, reason } = withProvider(llmCfg, 'reconstruct');
  const stats = {
    provider, degraded, reason: reason || null,
    calls: 0, toolCalls: 0, round: 0,
    proposal: null, problems: [], error: null,
  };

  const transcript = [];
  const material = buildPrompt(facts);
  // ⚠️ 2026-12-10（用户审阅 §5-3）：**研究实际查到的证据**。
  //
  // 工具结果里的 episode id（`sessionId#tN` 形式）被收集起来，
  // 落库时作为框架的证据引用 —— 这样框架的证据是"研究查到的"，
  // 而不是"反思层继承下来的二手摘要"。
  const foundEvidence = new Set();

  for (let round = 0; round <= Math.max(1, rounds); round += 1) {
    const forced = round === Math.max(1, rounds);
    stats.round = round;
    const prompt = [
      material,
      '',
      transcript.length ? `EVIDENCE SO FAR:\n${transcript.join('\n\n')}` : '',
      '',
      forced
        ? 'You are out of research rounds. CONCLUDE NOW from the evidence you already have.'
        : `Round ${round + 1} of ${rounds}. Ask up to 3 read-only tool calls, or conclude.`,
      forced
        ? 'Reply with ONE JSON object using the output format above. '
          + '"should_reconstruct": false is a valid, honest answer.'
        : 'Reply with ONE JSON object, nothing else. To query, use '
          + '{"calls":[{"tool":"ep.search","args":{...}}]}. To conclude, use '
          + '{"conclude":{...}}.',
    ].filter(Boolean).join('\n');

    if (stats.calls >= callsPerSeed) break;
    stats.calls += 1;

    let raw;
    try {
      // complete() 返回 {text, usage, model, ...}——不是裸字符串
      const res = await completeFn(prompt, useCfg, { system: RECON_SYSTEM, temperature: 0.6 });
      raw = res.text;
    } catch (error) {
      stats.error = error instanceof Error ? error.message : String(error);
      break;
    }

    const parsed = parseJsonObject(raw);
    if (opts.debug) {
      console.log('--- round', round, 'raw ---');
      console.log(String(raw).slice(0, 400));
    }
    if (!parsed) {
      transcript.push('[round ' + round + '] 输出无法解析');
      continue;
    }
    // 两种输出形状都接受：
    //   {"conclude": {...}}      —— Researcher 风格的包装
    //   {"should_reconstruct": ...} —— 模型直接给提案（实测 neon 倾向这种）
    const proposal = parsed.conclude ?? (
      parsed.should_reconstruct !== undefined ? parsed : null);
    if (proposal) {
      stats.proposal = proposal;
      stats.problems = validateProposal(proposal);
      stats.foundEvidence = [...foundEvidence];
      // ⚠️ 2026-12-10（用户审阅 §5-3）：**研究循环也要留痕**。
      //
      // 原来研究循环**什么都不记** ⇒ 它的工具调用、找到的 episode id
      // 全部丢失 ⇒ 落库的框架只能继承反思那一层的证据（而反思的证据
      // 是二手摘要，不是研究实际查到的东西）。
      recordTrail(db, {
        seed_kind: 'reconstruct',
        seed_ref: String(opts.seedRef ?? 'periodic'),
        round,
        conclusion: 'proposal',
        note: clip(JSON.stringify(proposal), 1200),
      });
      return stats;
    }
    for (const call of parsed.calls ?? []) {
      const fn = tools[call?.tool];
      if (!fn) {
        recordTrail(db, {
          seed_kind: 'reconstruct', seed_ref: String(opts.seedRef ?? 'periodic'),
          round, tool: String(call?.tool), note: 'unknown_tool',
        });
        continue;
      }
      const result = fn(call.args ?? {});
      stats.toolCalls += 1;
      // 从工具结果里摘出 episode id（`sessionId#tN` 形式）。
      for (const ref of episodeIdsIn(result.text)) foundEvidence.add(ref);
      // 记下这次查了什么、找到什么 —— 这是框架的**真实证据来源**。
      recordTrail(db, {
        seed_kind: 'reconstruct', seed_ref: String(opts.seedRef ?? 'periodic'),
        round, tool: String(call?.tool), args: call.args,
        hits: result.hits, note: clip(result.text, 800),
      });
      // 记录研究**实际查到**的 episode id —— 这些才是框架的证据。
      for (const id of episodeIdsIn(result.text)) stats.evidence.push(id);
      recordTrail(db, {
        seed_kind: 'reconstruct',
        seed_ref: String(opts.seedRef ?? 'periodic'),
        round,
        tool: call.tool,
        args: call.args ?? {},
        hits: result.hits,
        note: clip(result.text, 800),
      });
      transcript.push(
        '[round ' + round + '] ' + call.tool + ' -> ' + result.hits + ' hits\n'
        + String(result.text).slice(0, 2500),
      );
    }
  }

  // 没能在预算内给出结论——记下来，不假装成功
  stats.problems = ['research_budget_exhausted'];
  return stats;
}

function parseJsonObject(text) {
  const start = String(text ?? '').indexOf('{');
  const end = String(text ?? '').lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(String(text).slice(start, end + 1));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}
