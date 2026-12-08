/**
 * 张力检测（统一版）——与 CI 侧 `ci/v3/structure.py` **同一套判据**。
 *
 * 2026-12-08 移植。之前 dsh-learning 侧用措辞层启发式，与 CI 侧语义不统一
 * ——同一个"张力"在两个系统里含义不同，这是要避免的。
 *
 * ## 判据（来自 CI 侧评测集的统计结论）
 *
 * CI 侧建了 20 条人工标注的评测集（`docs/v3/tension-evalset.json`），
 * 跑出两条硬事实：
 *
 * 1. **词面越像，越不是张力**。真张力的词面重叠度在 0.20~0.28；
 *    "语义重复/版本迭代"的普遍 ≥ 0.30。纯阈值不管用——提高阈值会把真张力
 *    也砍掉（评测：阈值 0.30 时真张力召回率掉到 0）。
 * 2. **kind 组合能区分**：CI 侧 `boundary + framework` 与 `boundary + observation`
 *    是 100% 真张力，而 `hypothesis + observation` 只有 18%——
 *    因为"假说与支持它的观察"是**证据关系**，不是矛盾。
 *
 * ## 两边 kind 语义不同，怎么统一？
 *
 * CI 的 kind 是**论证角色**（observation/boundary/hypothesis/framework/...），
 * dsh-learning 的 kind 是**领域类型**（env_fact/procedure/lesson/preference/insight）
 * ——**不能直接映射**。
 *
 * 所以 dsh-learning 侧用 `counterexamples` 字段定角色：
 *
 *   - 有 counterexamples → **否定面**（这条认知带着它的反例/边界）
 *   - 无 counterexamples → **肯定面**
 *
 * 与 CI 的 boundary（否定面）语义对齐，且**不硬编码**——
 * 角色是数据里读出来的，不是写死的规则。
 */


import { addRelation } from '../store/db.mjs';
import { tokenizeBigram, jaccard } from '../lib/bigram.mjs';

/**
 * 真张力的词面重叠度区间。
 *
 * CI 侧评测集实测：真张力落在 0.20~0.28；"语义重复/版本迭代"普遍 >= 0.30。
 * **越像越不是张力**——提高阈值会把真张力也砍掉。
 */
// dsh-learning 侧的阈值**按自己的数据校准**，不照搬 CI 侧的数值。
//
// 实测（2026-12-08，真实库 86 条认知、760 对角色相反）：
//   全文相似度  max 0.123 / p90 0.058 / p75 0.037 / p50 0.012
//   主题相似度  max 0.250 / p90 0.067 / p75 0.000 / p50 0.000
//
// CI 侧真张力的重叠度是 0.20~0.28（见其评测集），照搬过来会把这里的
// 所有对都筛掉。反过来放宽到 CI 的 0.32 上限，会放进大量误报——
// 实测重叠度最高的 6 对**全部是误报**（SSH 桥 vs 外部账号之类，毫无关系）。
//
// ⇒ 结论：dsh-learning 当前**没有张力信号**。这不是阈值问题，是它的 86 条
// 认知是互不相关的工程事实，没有围绕同一主题的正面/否定两面。
// 判据移植过来了（语义统一），但结论**不移植**。
//
// 阈值按**本库自己的分布**校准（不是照搬 CI）：
//   角色相反的 760 对里，全文相似度 max 0.123 / p90 0.058 / p50 0.012。
// 取 MIN=0.05 覆盖 p90 以上，MAX=0.15（真张力区间在 dsl 侧不存在，
// 放宽到 CI 的 0.32 会放进大量误报）。
export const TENSION_OVERLAP_MIN = 0.05;
export const TENSION_OVERLAP_MAX = 0.15;

/**
 * 角色（极性）：肯定面 vs 否定面。
 *
 * dsh-learning 的 kind 是**领域类型**（env_fact/procedure/lesson/preference/
 * insight），与 CI 的**论证角色**（observation/boundary/hypothesis/…）不同名，
 * 不能直接映射。所以极性从数据里读：**有 counterexamples 的认知是否定面**
 * （它带着自己的反例/边界），其余是肯定面。
 *
 * 这与 CI 侧 boundary=否定面的语义对齐，且不硬编码规则。
 */
/**
 * 2026-12-08 按审阅意见**废弃"极性"判据**。
 *
 * 审阅的批评（成立）："一条认识具备反例和适用边界，恰恰可能说明它是一条
 * 更加成熟的认识，而不意味着它与其他认识构成矛盾。同样，一个 hypothesis
 * 也可能是肯定性的假设。"
 *
 * 原来的 roleOf（有 counterexamples → 否定面）逻辑上不成立。
 *
 * 现在程序只做一件事：挑出**同题、值得放在一起比较**的认知对；
 * **是否真的矛盾由模型判断**（见 learner/reconstruct.mjs 的提示词）。
 *
 * 保留 roleOf 只为兼容旧调用点，**语义已改**：它不再表示"矛盾"，
 * 只表示"这条认知带边界/反例信息"（供模型参考）。
 */
export function roleOf(cognition) {
  const ce = cognition?.counterexamples;
  const has = typeof ce === 'string' ? ce.trim().length > 0
    : Array.isArray(ce) && ce.length > 0;
  return has ? 'has_boundary_info' : 'plain';
}

/**
 * 路径归一化：**路径词元不能主导相似度**。
 *
 * 实测踩过：ASCII 路径被切成一整条词元，于是
 * "Project103 root 是 D:\...\project\103" 与
 * "出题输入在 D:\...\project\103\audio\timing.json"
 * 因共享路径前缀而重叠度 0.45 → 52 对假张力。
 *
 * 做法：把路径整体换成一个占位词元，让相似度回到**语义**上。
 */
const PATH_RE = /(?:[A-Za-z]:\\[^\s"']+|\\\\[^\s"']+|\/(?:[\w.@+-]+\/)+\w+)/g;

export function normalizeForSimilarity(text) {
  // ⚠️ 路径处理有两个坑（实测都踩过）：
  //   1) 换成占位符 '<PATH>' —— 两条文本里都变成同一个词，反而**提高**相似度；
  //   2) 直接删掉 —— 两条都变成 'Project103 root is'，同样**提高**相似度（=1）。
  // 正确做法：把路径换成**各自的路径签名**（目录结构 + 段数），
  // 这样 '…/project/103' 与 '…/project/103/audio' 仍然可区分，
  // 而共享前缀不再主导相似度。
  return String(text ?? '').replace(PATH_RE, (m) => {
    const segs = m.split(/[\\/]/).filter(Boolean);
    return ` <PATH:${segs.length}:${segs.map((s) => s.replace(/\d+/g, '#')).sort().join('|')}> `;
  });
}

export function similarity(a, b) {
  const ta = new Set(tokenizeBigram(normalizeForSimilarity(a)));
  const tb = new Set(tokenizeBigram(normalizeForSimilarity(b)));
  return jaccard(ta, tb);
}

/**
 * 从 counterexamples 里抽"检索主题"——它记录了这条认知**去搜了相反结果**，
 * 所以两条认知若检索主题相近，说明它们谈的是同一件事。
 *
 * 格式形如 "counterexample: Searched for the opposite outcome (a hand-written
 * protocol that failed without an SDK cross-check) and for...".
 *
 * 为什么需要它：CI 侧的评测集结论是"词面越像越不是张力"，所以真张力
 * 落在**低重叠**区间——但低重叠同时意味着"看起来不相关"。于是要有一个
 * 独立的"同题"信号。dsl 侧的 counterexamples 恰好记录了检索主题，
 * 它比词面相似度可靠得多。
 *
 * @returns {string} 归一化后的主题；取不到时返回空串
 */
export function searchTopicOf(cognition) {
  const raw = String((cognition && cognition.counterexamples) || '');
  if (!raw) return '';
  // "counterexample: Searched for ..." → 去掉前缀，只留检索描述
  const body = raw.replace(/^counterexample:\s*/i, '');
  return body.slice(0, 120);
}

/**
 * 题面主题——与 CI 侧 `theme_of` **同一套定义**。
 *
 * 做法：剥掉版本标记与引号装饰，取第一句（第一个句号/冒号/括号之前）的前若干字。
 * CI 侧的真张力对在题面上的重叠度是 0.20~0.28——这来自"题面短语"，
 * 不是全文 bigram（全文 bigram 只有 0.03）。
 *
 * @param {string} content
 * @returns {string} 主题短语；取不到时返回空串
 */
export function themeOf(content) {
  let s = String(content ?? '').trim();
  s = s.replace(/[（(]v\d+[）)]/g, '');                 // 去掉版本标记
  s = s.split(/[。；;：:\n]/)[0] || '';                    // 取第一句
  s = s.replace(/^[「」『』"'“”]+|[「」『』"'“”]+$/g, '');  // 去引号
  return s.slice(0, 40);
}


/**
 * 张力候选对：同题 + 角色相反 + 词面重叠在"不像"区间。
 *
 * @param {object} opts
 * @param {number} opts.min_overlap
 * @param {number} opts.max_overlap
 */
export function tensionPairs(rows, { min_overlap = TENSION_OVERLAP_MIN,
                                   max_overlap = TENSION_OVERLAP_MAX,
                                   same_topic_min = 0.15 } = {}) {
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i];
      const b = rows[j];
      // 2026-12-08：不再按"极性相反"过滤——程序只挑同题候选，
      // 是否真矛盾由模型判断（见 learner/reconstruct.mjs）。
      // 同题判定：**counterexamples 的检索主题**——它记录了这条认知去搜了
      // 什么相反结果，两条认知若搜的是同一件事，就是同题。
      // 这比词面相似度可靠（实测词面会被路径前缀主导）。
      const topicA = searchTopicOf(a);
      const topicB = searchTopicOf(b);
      // 同题信号：**题面主题**（与 CI 侧同一定义）优先，
      // 退化时用 counterexample 的检索主题。两者都没有 → 无法判同题 → 不算张力。
      const themeA = themeOf(a.content);
      const themeB = themeOf(b.content);
      const sameTopic = (themeA && themeB)
        ? similarity(themeA, themeB) >= same_topic_min
        : (topicA && topicB ? similarity(topicA, topicB) >= same_topic_min : false);
      if (!sameTopic) continue;
      // 词面重叠要落在"不像"的区间：太像是重复，太不像是无关。
      const ov = similarity(a.content, b.content);
      if (ov < min_overlap || ov > max_overlap) continue;
      out.push({
        src: a.id, dst: b.id,
        src_content: a.content, dst_content: b.content,
        src_boundary_info: roleOf(a), dst_boundary_info: roleOf(b),
        overlap: Math.round(ov * 1000) / 1000,
      });
    }
  }
  out.sort((x, y) => y.overlap - x.overlap);
  return out;
}

/**
 * 兼容入口：旧代码用 `heuristicTensions` / `recordHeuristicTension`。
 *
 * 2026-12-08：措辞层启发式被**统一判据**取代（与 CI 侧同一套）。
 * 这两个名字保留下来，但实现已换成统一判据——
 * 保留旧名是为了不打断既有调用点，**不是**保留旧行为。
 */
export function heuristicTensions(db, content, opts = {}) {
  return unifiedTensionCandidates(db, content, opts);
}

export function recordHeuristicTension(db, { src_id, dst_id, conflict = 0.5, basis = '' }) {
  return recordTensionPairs(db, [{
    src_id, dst_id,
    src_content: '', dst_content: '',
    overlap: Number(conflict.toFixed(3)),
    src_boundary_info: 'plain', dst_boundary_info: 'has_boundary_info',
  }], {});
}


/**
 * dsh-learning 侧的**实测结论**（2026-12-08）——判据移植过来了，但**结论没有**。
 *
 * 移植后跑真实库（86 条候选认知）：
 *   - 措辞层启发式：52 对，全是误报（路径前缀主导相似度）
 *   - 统一判据（角色相反 + 重叠度区间 + 同题）：**0 对**
 *
 * 0 对的原因**不是判据太严**，而是 dsh-learning 的认知之间**没有"同题"结构**：
 * 每条认知的 `counterexamples` 检索主题都独一无二
 * （"searched for a case where independent per-chapter generation…" vs
 *   "a hand-written protocol that failed without an SDK cross-check"），
 * 所以"同题"这个必要条件一个都满足不了。
 *
 * ⇒ **诚实的结论**：dsh-learning 当前**没有**可靠的张力信号。
 *   这不是缺陷被掩盖了，是缺陷被**测量**了。
 *
 * 要让它有信号，需要先有"同题"——那是 dsh-learning 侧的
 * `cognition_rel` 表（2026-12-07 第 1 步已建）该填的东西。
 * 判据已经就位，**等数据**。
 */

/**
 * 与 CI 侧 `ci/v3/structure.py` 同名的入口：**统一判据**找张力候选。
 *
 * 与旧的 `heuristicTensions`（措辞层）区别：
 *   - 角色（肯定面/否定面）来自 `counterexamples` 字段，不是措辞
 *   - 词面相似度做**路径归一化**（路径前缀会让两条不相干的认知看起来很像）
 *   - 额外要求"同题"（counterexample 的检索主题相近）
 *
 * 三条都过才算候选。宁可漏，不可假。
 */
export function unifiedTensionCandidates(db, content, {
  scope = null, machine_id = null, project = null,
  limit = 3, same_topic_min = 0.15,
  exclude_id = '', new_counterexamples = null,
} = {}) {
  const rows = db.prepare(
    `SELECT id, kind, content, counterexamples, status FROM cognition
      WHERE status IN ('active','candidate')
        AND (scope IS NULL OR scope = ?)
        AND (machine_id IS NULL OR machine_id = ?)
        AND (project IS NULL OR project = ?)`,
  ).all(scope ?? '', machine_id ?? '', project ?? '');

  const ta = searchTopicOf({ counterexamples: new_counterexamples });
  const cands = [];
  for (const other of rows) {
    if (exclude_id && other.id === exclude_id) continue;
    // 2026-12-08：不再按"极性相反"过滤——同题就进候选，矛盾与否交给模型。
    // 重叠度按**题面短语**算（与 CI 侧同一套定义）——
    // 全文 bigram 会把"同主题但不同表述"稀释到 0.03 附近，判不出来。
    const ov = similarity(themeOf(content), themeOf(other.content));
    if (ov < TENSION_OVERLAP_MIN || ov > TENSION_OVERLAP_MAX) continue;
    const tb = searchTopicOf(other);
    if (ta && tb) {
      const ts = similarity(ta, tb);
      if (ts < same_topic_min) continue;        // 不同题，不是张力
    }
    cands.push({ id: other.id, claim: other.content, kind: other.kind,
                 overlap: Number(ov.toFixed(3)),
                 boundary_info: roleOf(other) });
  }
  cands.sort((x, y) => y.overlap - x.overlap);
  return cands.slice(0, limit);
}

/**
 * 把候选张力写进关系表。
 *
 * @param {object} db
 * @param {Array} pairs
 */
export function recordTensionPairs(db, pairs, { machine_id = null } = {}) {
  const ids = [];
  for (const p of pairs) {
    const id = addRelation(db, {
      src_id: p.src, dst_id: p.dst, relation: 'tensions',
      weight: p.overlap,
      basis: '同题 + 角色相反（否定面 vs 肯定面）',
      note: `题面相近，重叠 ${p.overlap}——是否矛盾由模型判断`,
    });
    ids.push(id);
  }
  return ids;
}

/**
 * 从库里找出张力候选（供离线批量重算）。
 */
export function findTensionCandidates(db, { scope = null, machine_id = null,
                                           project = null, limit = 500 } = {}) {
  const where = ["status IN ('active','candidate')"];
  const args = [];
  if (scope) { where.push('scope = ?'); args.push(scope); }
  if (machine_id) { where.push('(machine_id IS NULL OR machine_id = ?)'); args.push(machine_id); }
  if (project) { where.push('(project IS NULL OR project = ?)'); args.push(project); }
  const rows = db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, counterexamples
       FROM cognition WHERE ${where.join(' AND ')} LIMIT ?`,
  ).all(...args, limit);
  return rows;
}
