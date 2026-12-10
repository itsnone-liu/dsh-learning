/**
 * 认知的生命周期判定（2026-12-10 用户评审第 6 条的延伸）。
 *
 * ## 用户的要求
 *
 * > 「长期则应当将低频冷却与认知失效区分开：
 * > 长期未使用 → 降低活跃度 / 内容重复 → 合并、归纳 / 认识过时 → 标记失效 /
 * > 被新证据否定 → 修订或退役 / 当前不相关 → 退出工作记忆。
 * > **不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回。**」
 *
 * ## 关键区分
 *
 * | 情况        | 正确处理    | lifecycle      | status 变？ | 还能召回？ |
 * |------------|-----------|----------------|-------------|-----------|
 * | 长期未使用   | 降低活跃度  | `cooling`      | ✘           | ✔（落 cold）|
 * | 内容重复     | 合并、归纳  | `duplicate`    | 合并时 → retired | 合并后 ✔ |
 * | 认识过时     | 标记失效    | `stale`        | → retired   | ✘         |
 * | 被新证据否定 | 修订或退役  | `superseded`   | → retired 或被修订 | ✘ |
 * | 当前不相关   | 退出工作记忆 | `current`（不变）| ✘         | ✔（靠召回筛选）|
 *
 * ⇒ **只有 stale / superseded 动 status。**
 *   "未使用"和"不相关"都不该让仍然成立的认知变得无法召回。
 *
 * ## 与 `enforceCapacity` 的分工
 *
 * - `enforceCapacity`（learner/curate.mjs）：容量压力下的**自动**判定
 *   —— 冷却 + 退役已失效的 + 兜底退役最不活跃的。
 * - 本模块：**显式**判定 —— 谁判定某条认知过时了/被否定了，
 *   就调这里的 API。
 */

import { recordStage } from '../store/db.mjs';

/** lifecycle 的合法取值。 */
export const LIFECYCLES = ['current', 'cooling', 'duplicate', 'stale', 'superseded'];

/**
 * 会让 status 变成 retired 的 lifecycle（**只有这两种**）。
 *
 * ⚠️ `cooling` / `duplicate` **不在这里** ——
 *   它们表示"还成立，只是不活跃"或"该合并"，
 *   退役它们就违背了"不要仅仅因为容量不足就让仍然成立的认知无法召回"。
 */
export const TERMINAL_LIFECYCLES = ['stale', 'superseded'];

/**
 * 标记一条认知的生命周期状态。
 *
 * @param {object} db
 * @param {string} id - cognition id
 * @param {string} lifecycle - LIFECYCLES 之一
 * @param {object} [opts]
 * @param {string} [opts.reason] - 为什么这么判（可追溯）
 * @param {boolean} [opts.retire=true] - stale/superseded 时是否直接退役
 * @param {string} [opts.supersededBy] - 被哪条取代了（superseded 时用）
 * @returns {{ok:boolean, id?:string, action?:string, reason?:string}}
 */
export function markLifecycle(db, id, lifecycle, {
  reason = null, retire = true, supersededBy = null,
} = {}) {
  const lc = String(lifecycle ?? '').trim();
  if (!LIFECYCLES.includes(lc)) {
    return { ok: false, reason: `unknown_lifecycle:${lc}` };
  }
  const row = db.prepare('SELECT id, status, kind FROM cognition WHERE id=?').get(id);
  if (!row) return { ok: false, reason: 'no_such_cognition' };

  const now = Date.now();
  const terminal = TERMINAL_LIFECYCLES.includes(lc);

  if (terminal && retire && row.status === 'active') {
    db.prepare(
      `UPDATE cognition SET lifecycle=?, lifecycle_reason=?, status='retired',
         retired_reason=?, updated_at=? WHERE id=?`,
    ).run(lc, reason, `lifecycle:${lc}`, now, id);
    // 被取代的那条要记下"被谁取代"—— 那是"修订"的依据。
    if (lc === 'superseded' && supersededBy) {
      db.prepare('UPDATE cognition SET supersedes=? WHERE id=?').run(supersededBy, id);
    }
    recordStage(db, { cognition_id: id, stage: 'curated', signal: `lifecycle:${lc}`, value: 1 });
    return { ok: true, id, action: 'retired', reason };
  }

  db.prepare(
    'UPDATE cognition SET lifecycle=?, lifecycle_reason=?, updated_at=? WHERE id=?',
  ).run(lc, reason, now, id);
  recordStage(db, { cognition_id: id, stage: 'curated', signal: `lifecycle:${lc}`, value: 0 });
  return { ok: true, id, action: 'marked', reason };
}

/**
 * 记一条新认知**取代**了一条旧认知。
 *
 * ⇒ 旧的那条标记 `superseded`（可退役），新的那条记 `supersedes`。
 * 这是"被新证据否定 → 修订或退役"的落地点。
 *
 * @returns {{ok:boolean, oldId?:string, newId?:string, reason?:string}}
 */
export function markSuperseded(db, oldId, newId, { reason = null, retire = true } = {}) {
  const r = markLifecycle(db, oldId, 'superseded', {
    reason: reason ?? `被 ${newId} 取代`,
    retire,
    supersededBy: newId,
  });
  if (!r.ok) return r;
  db.prepare('UPDATE cognition SET supersedes=? WHERE id=?').run(oldId, newId);
  return { ok: true, oldId, newId };
}

/**
 * 统计各 lifecycle 的分布（给 nightly 报告用）。
 *
 * @returns {Object<string, number>}
 */
export function lifecycleCounts(db) {
  const rows = db.prepare(
    `SELECT COALESCE(lifecycle, 'unknown') AS lc, COUNT(*) AS n
       FROM cognition WHERE status = 'active' GROUP BY lc`,
  ).all();
  const out = { unknown: 0, current: 0, cooling: 0, duplicate: 0, stale: 0, superseded: 0 };
  for (const r of rows) out[r.lc] = r.n;
  return out;
}
