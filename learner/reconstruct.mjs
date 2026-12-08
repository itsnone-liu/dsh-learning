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
import { randomUUID } from 'node:crypto';

/**
 * 程序提供的**事实**：张力、未消解张力、认知内容、主题聚集。
 *
 * 不排序、不打分——判断权在模型。这里只保证信息**准确且可复算**。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{tension_count: number, clusters: Array, cognition_count: number}}
 */
export function gatherFacts(db) {
  const rows = db.prepare(
    "SELECT src_id, dst_id, weight, note, found_at FROM cognition_rel " +
    "WHERE relation = 'tensions' AND resolved_at IS NULL",
  ).all();

  const tensions = [];
  for (const r of rows) {
    const a = db.prepare("SELECT id, kind, content, counterexamples FROM cognition WHERE id = ?").get(r.src_id);
    const b = db.prepare("SELECT id, kind, content, counterexamples FROM cognition WHERE id = ?").get(r.dst_id);
    if (!a || !b) continue;
    tensions.push({
      src: a.id, dst: b.id, src_kind: a.kind, dst_kind: b.kind,
      src_content: a.content, dst_content: b.content,
      weight: r.weight, note: r.note || '',
    });
  }

  // 主题聚类：按题面主题词（与 CI 侧 theme_of 同构）
  const topics = new Map();
  for (const t of tensions) {
    const key = themeOf(t.src_content).slice(0, 12) || '其他';
    if (!topics.has(key)) topics.set(key, []);
    topics.get(key).push(t);
  }
  const clusters = [...topics.entries()]
    .filter(([, v]) => v.length >= 2)
    .map(([topic, v]) => ({ topic, count: v.length, tensions: v }))
    .sort((a, b) => b.count - a.count);

  const cognition = db.prepare("SELECT COUNT(*) AS n FROM cognition").get().n;
  return { tension_count: tensions.length, clusters, cognition_count: cognition };
}

/**
 * 题面主题——与 CI 侧 `theme_of` **同一套定义**。
 *
 * 剥掉版本标记与引号装饰，取第一句（第一个句号/冒号/括号之前）的前若干字。
 *
 * @param {string} content
 * @returns {string}
 */
export function themeOf(content) {
  let s = String(content ?? '').replace(/[（(]v\d+[）)]/g, '');
  s = String(s).split(/[。；;：:\n]/)[0] ?? '';
  s = s.trim().replace(/^[「」『』"'“”]+|[「」『』"'“”]+$/g, '');
  return s.slice(0, 40);
}

export { tokenizeBigram, jaccard };


export const RECONSTRUCTION_PROMPT = `你是一个在长期工作中积累了大量认知的 Agent。
现在有一个关键问题要你判断：

# 当前认知体系里未消解的张力
{facts}

# 你的任务

判断**是否值得做一次"认知重构"**——即：跳出现有理解框架，换一个角度重新理解
一类问题（可能借用其他领域的结构，比如数学、物理学、控制论、信号处理、生物学等）。

重构的判据（不是清单，是判断依据）：
- 已有方法经过多次改进，仍然无法解决根本问题
- 不同问题反复出现相似的失败结构
- 已有认知之间产生无法消解的矛盾
- 局部解决方案越来越多，但整个体系越来越复杂
- 现有理论能够描述现象，却不能解释现象
- 出现具有较高价值、但原有体系无法处理的新问题

**这些不是硬编码的触发词，也不是必须满足多少次失败才能启动的门槛**，
而是供你自主判断是否值得开展认知重构的依据。
有时一个新的重大现象就足以推动认知突破，不必机械等待大量经历。

# 输出（只输出一个 JSON 对象，不要别的）

{{
  "should_reconstruct": true 或 false,
  "direction": "若为 true：新的理解方向是什么（一句话）",
  "reason": "为什么值得/不值得",
  "borrowed_from": "若为 true：你借用了哪个领域的什么结构",
  "new_question": "若为 true：当前体系推不出的新问题（必填）",
  "how_to_check": "若为 true：怎么用现有数据检验它（必填）"
}}

⚠️ new_question 与 how_to_check 缺失时，这次重构**不算数**——
一个说不出新问题、也检验不了的框架，只是听起来深刻而已。`;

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

  const id = `cog_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO cognition(id, kind, scope, machine_id, project, content, evidence_refs,
       counterexamples, related, supersedes, status, revision, confidence, created_at,
       updated_at, last_recalled_at, recall_count, retired_reason, origin)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    'framework',
    'project',
    proposal.machine_id ?? null,
    proposal.project ?? null,
    claim,
    JSON.stringify(opts.evidenceRefs ?? []),
    frameworkBoundary(proposal) || null,
    null,
    null,
    'candidate',            // ⚠️ 只能是 candidate
    1,
    opts.confidence ?? 0.5,
    now, now, null, 0, null,
    'analogy',              // 框架天然是类比重构的产物
  );
  return { action: 'inserted', id, status: 'candidate', claim };
}
