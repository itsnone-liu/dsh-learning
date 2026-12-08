/**
 * 张力检测：新认知与已有认知**对不上**时，把它记下来，而不是抹平。
 *
 * 2026-12-07 第 1 步。
 *
 * ## 为什么
 *
 * "体系性矛盾"是认知重构的候选信号之一——但它必须**有地方表达**。
 * 实测（改造前）：92 条认知之间**零关系**，`related` 字段 0 条非空。
 * 于是"识别体系性矛盾"这件事在数据层就做不了——不是因为算法难，
 * 是因为矛盾无处安放。
 *
 * ## 确定性部分 vs 模型部分
 *
 * 借鉴 Veritas 的分工：**模型检测矛盾，确定性程序裁决与落库**。
 * 本模块是确定性的那一半——它不判断"这两条认知是否真的矛盾"，
 * 只负责把**候选**关系按可核验的规则写进关系表。
 *
 * 模型那一半（归纳时主动报告矛盾）在 applyCandidate 里调用
 * `recordExplicitTension`；启发式那一半（措辞信号）是 `heuristicTensions`。
 */

import { addRelation } from '../store/db.mjs';
import { tokenizeBigram, jaccard } from '../lib/bigram.mjs';

/**
 * 矛盾措辞信号。
 *
 * 这些是**候选信号**，不是判据——命中只说明"这两条认知值得人工看一眼"，
 * 真正的矛盾由模型判断。所以这里的产出全部是 candidate 级关系，
 * 不自动升 active。
 */
const CONTRADICTION_MARKERS = [
  '但是', '但', '然而', '反而', '却', '尽管', '与之相反', '不一致', '矛盾',
  '不成立', '并非', '其实不是', '恰恰相反', '与之前',
  '但如果', '例外', '除了', '除非',
];

/**
 * 否定词——出现在一句里，会削弱该句与其他句的相容性。
 */
const NEGATIONS = ['不', '没', '无', '非', '勿', '别', '无法', '不能', '不会', '不该'];

/**
 * 判断两条认知**措辞上**是否冲突（启发式）。
 *
 * @returns {number} 0~1 的冲突度；0 表示没有明显信号
 */
export function heuristicConflict(a, b) {
  const textA = String(a || '');
  const textB = String(b || '');
  if (!textA || !textB) return 0;

  // 强信号：一句有否定词，另一句有对应的肯定表述，且主题重叠。
  // ⚠️ 两个 API 的形状不对称（实测踩过）：
  //   tokenizeBigram 返回**数组**（lib/bigram.mjs:35）
  //   jaccard 要求第二个参数是 **Set**（lib/bigram.mjs:64）
  // 所以两边都要转成 Set，直接传数组会抛 "b.has is not a function"。
  const ta = new Set(tokenizeBigram(textA));
  const tb = new Set(tokenizeBigram(textB));
  const overlap = jaccard(ta, tb);
  if (overlap < 0.12) return 0;          // 主题都不沾边，谈不上冲突

  let score = 0;
  const aHasNeg = NEGATIONS.some((w) => textA.includes(w));
  const bHasNeg = NEGATIONS.some((w) => textB.includes(w));
  const aHasMarker = CONTRADICTION_MARKERS.some((w) => textA.includes(w));
  const bHasMarker = CONTRADICTION_MARKERS.some((w) => textB.includes(w));

  if (aHasNeg !== bHasNeg) score += 0.45;          // 一肯定一否定
  if (aHasMarker || bHasMarker) score += 0.35;      // 出现转折/矛盾措辞
  if (overlap >= 0.3) score += 0.1;                  // 主题高度重合

  return Math.min(1, score);
}

/**
 * 找出与新认知存在**措辞冲突**候选的已有认知。
 *
 * @param db - store
 * @param content - 新认知内容
 * @param opts.scope / opts.machine_id / opts.project - 可见范围
 * @param opts.limit - 最多返回几条
 * @returns {Array<{id: string, content: string, conflict: number}>}
 */
export function heuristicTensions(db, content, {
  scope = 'user', machine_id = '', project = '', limit = 5, minConflict = 0.5,
} = {}) {
  const rows = db.prepare(
    `SELECT id, content FROM cognition
      WHERE status IN ('active','candidate')
        AND (scope = ? OR (? = 'user' AND scope = 'user'))
        AND (machine_id IS NULL OR machine_id = ?)
        AND (project IS NULL OR project = ?)`,
  ).all(scope, scope, machine_id ?? '', project ?? '');

  const out = [];
  for (const row of rows) {
    const conflict = heuristicConflict(content, row.content);
    if (conflict >= minConflict) out.push({ id: row.id, content: row.content, conflict });
  }
  out.sort((a, b) => b.conflict - a.conflict);
  return out.slice(0, limit);
}

/**
 * 记录一条**显式**张力——模型在归纳时主动报告的矛盾。
 *
 * 这是最可靠的一类：模型明确说"这两条对不上"。
 */
export function recordExplicitTension(db, {
  src_id, dst_id, note = '', basis = '', weight = 1.0, relation = 'tensions',
}) {
  return addRelation(db, {
    id: relId(src_id, dst_id, relation),
    src_id, dst_id, relation, weight,
    basis, note: note || '模型在归纳时报告的矛盾',
  });
}

/**
 * 记录一条**启发式**张力候选（措辞信号）。
 */
export function recordHeuristicTension(db, { src_id, dst_id, conflict = 0.5, basis = '' }) {
  return addRelation(db, {
    id: relId(src_id, dst_id, 'tensions'),
    src_id, dst_id, relation: 'tensions',
    weight: Math.min(1, conflict),
    basis,
    note: '措辞启发式候选（待人工/模型复核）',
  });
}

/**
 * 记录一条**支持**关系——两条认知互为佐证。
 */
export function recordSupport(db, { src_id, dst_id, weight = 0.5, basis = '', note = '' }) {
  return addRelation(db, {
    id: relId(src_id, dst_id, 'supports'),
    src_id, dst_id, relation: 'supports', weight, basis,
    note: note || '同题互证',
  });
}

function relId(a, b, relation) {
  const [x, y] = [String(a), String(b)].sort();
  return `rel_${relation}_${x}_${y}`.slice(0, 120);
}
