/**
 * 反思机会事件（方案 §6.3 的最小事件契约）。
 *
 * ## 它是什么
 *
 * 一次**反思的机会** —— 不是反思本身。
 *
 * | type | 含义 |
 * |---|---|
 * | `project_completed`  | 一个真实项目或有意义的阶段结束了 |
 * | `milestone_completed`| 阶段内的里程碑完成 |
 * | `project_bottleneck` | 原有方法经过必要探索仍难以推进 |
 * | `periodic_review`   | 低频周期回顾（兜底机会） |
 * | `cognitive_lead`    | 工作中自主发现的联想（已由 cognition_note 承担） |
 *
 * ## 为什么要有这个表
 *
 * 方案 §6.1："**事件提供反思机会，而非强制重构。**"
 * 事件只是说"现在有个机会可以回顾一下"，**不保证**会发生回顾。
 *
 * 而 P1-2 的低频反思是**兜底**（每周一次）。有了事件通道，
 * "项目刚完成"这种**材料最新鲜**的时刻不必等到下周。
 *
 * ## 关键设计：事件不自动触发反思
 *
 * 事件进队列，**由上层决定**什么时候消费。理由：
 *   - 反思要**材料齐全**才有价值（方案 §6.4：面向完整问题）；
 *   - 项目刚完成时，Agent 可能还在收尾，材料还不全；
 *   - 一次反思要调模型，不能被事件流冲垮。
 *
 * ## 重复合并
 *
 * 方案 §6.3："同一阶段、同一瓶颈的重复通知应合并；
 * 只有新的实践、结果或认知材料出现时才重新考虑。不要将未变化的难题
 * 每天重复提交给模型。"
 *
 * ⇒ 同一 (project, task/stage, type) 的事件会**合并**：
 *   - 内容指纹相同 ⇒ 只是加强计数，不新建；
 *   - 指纹不同（说明有了新实践/结果）⇒ 更新内容，刷新 updated_at。
 *
 * @module dsh-learning/store/opportunity
 */
import { createHash } from 'node:crypto';

/** 反思机会的类型。 */
export const OPPORTUNITY_TYPES = new Set([
  'project_completed',
  'milestone_completed',
  'project_bottleneck',
  'periodic_review',
  'cognitive_lead',
]);

/** 机会的处理状态。 */
export const OPPORTUNITY_STATUSES = new Set(['pending', 'reviewed', 'deferred']);

/**
 * 事件的稳定 id。
 *
 * 由 (agent_scope, 项目, 阶段/任务, 类型) 决定 —— **不含内容**。
 * 因为"同一阶段的重复通知"就是同一个 id，靠内容指纹区分强弱。
 *
 * ⚠️ 2026-12-10（用户审阅第 6 条）：**必须包含 agent_scope**。
 * 原来不含 ⇒ 两个 Agent（或两个同名项目）会产生**相同的 id** ⇒
 * 事件互相覆盖、A 的事件被 B 的"更新"掉。
 */
export function opportunityId({ agent_scope = '', project_id = '', task_or_stage_id = '', type = '' }) {
  const h = createHash('sha1')
    .update(`${agent_scope}|${project_id}|${task_or_stage_id}|${type}`)
    .digest('hex')
    .slice(0, 12);
  return `opp_${h}`;
}

/** 内容指纹：摘要 + 证据引用。变了就说明"有了新实践/结果/材料"。 */
function contentDigest(summary, evidenceRefs) {
  const refs = [...(evidenceRefs ?? [])].map(String).sort().join(',');
  return createHash('sha1')
    .update(`${String(summary ?? '').replace(/\s+/g, ' ').trim()}|${refs}`)
    .digest('hex')
    .slice(0, 12);
}

/**
 * 记录一次反思机会。
 *
 * 幂等且**合并**（方案 §6.3）：
 *   - 同 id + 同内容指纹 ⇒ `reinforced`（计数+1，不新建）
 *   - 同 id + 新内容指纹 ⇒ `updated`（内容变了，说明有新实践/结果）
 *   - 新 id ⇒ `inserted`
 *
 * @returns {{action:'inserted'|'reinforced'|'updated', id:string, count:number}}
 */
export function recordOpportunity(db, rec) {
  const type = String(rec.type ?? '').trim();
  if (!OPPORTUNITY_TYPES.has(type)) {
    throw new Error(`未知反思机会类型: ${type}（可选: ${[...OPPORTUNITY_TYPES].join(', ')}）`);
  }
  const summary = String(rec.summary ?? '').replace(/\s+/g, ' ').trim();
  if (!summary) throw new Error('反思机会需要 summary（说清发生了什么）');

  const projectId = String(rec.project_id ?? '').trim();
  const taskId = String(rec.task_or_stage_id ?? '').trim();
  const agentScope = String(rec.agent_scope ?? 'user').trim();
  const id = opportunityId({
    agent_scope: agentScope, project_id: projectId, task_or_stage_id: taskId, type,
  });
  const evidence = Array.isArray(rec.evidence_refs) ? rec.evidence_refs.map(String) : [];
  const digest = contentDigest(summary, evidence);
  const now = Date.now();

  const existing = db.prepare(
    'SELECT id, digest, count, status FROM reflection_opportunity WHERE id = ?',
  ).get(id);

  if (existing) {
    if (existing.digest === digest) {
      // 没变化 ⇒ 只是重复通知，加强计数（不重新提交给模型）。
      db.prepare(
        'UPDATE reflection_opportunity SET updated_at = ?, count = count + 1 WHERE id = ?',
      ).run(now, id);
      return { action: 'reinforced', id, count: (existing.count ?? 1) + 1 };
    }
    // 内容变了 ⇒ 有新实践/结果 ⇒ 更新并重新变回 pending（值得再看一眼）。
    db.prepare(
      `UPDATE reflection_opportunity
          SET summary = ?, evidence_refs = ?, digest = ?, updated_at = ?,
              count = count + 1, status = 'pending'
        WHERE id = ?`,
    ).run(summary, JSON.stringify(evidence), digest, now, id);
    return { action: 'updated', id, count: (existing.count ?? 1) + 1 };
  }

  db.prepare(
    `INSERT INTO reflection_opportunity(id, agent_scope, project_id, task_or_stage_id, type,
       summary, evidence_refs, digest, status, created_at, updated_at, count)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`,
  ).run(
    id,
    agentScope,
    projectId || null,
    taskId || null,
    type,
    summary,
    JSON.stringify(evidence),
    digest,
    'pending',
    now, now,
  );
  return { action: 'inserted', id, count: 1 };
}

/**
 * 列待处理的反思机会。
 *
 * 默认只给 `pending` —— 已处理/已暂缓的不是新机会。
 * 按 `updated_at` 升序 ⇒ **最早的先处理**（材料可能已经不新鲜了）。
 */
export function listOpportunities(db, { limit = 10, statuses = ['pending'] } = {}) {
  const st = (statuses ?? []).filter((s) => OPPORTUNITY_STATUSES.has(s));
  if (st.length === 0) return [];
  const rows = db.prepare(
    `SELECT * FROM reflection_opportunity
      WHERE status IN (${st.map(() => '?').join(',')})
      ORDER BY updated_at ASC LIMIT ?`,
  ).all(...st, limit);
  return rows.map((r) => {
    let refs = [];
    try { refs = JSON.parse(r.evidence_refs ?? '[]'); } catch { refs = []; }
    return { ...r, evidence_refs: refs };
  });
}

/** 改状态。reviewed / deferred 都是终态之外的可回退状态。 */
export function updateOpportunityStatus(db, id, status) {
  if (!OPPORTUNITY_STATUSES.has(status)) {
    throw new Error(`未知 opportunity status: ${status}`);
  }
  const row = db.prepare('SELECT id FROM reflection_opportunity WHERE id = ?').get(String(id ?? ''));
  if (!row) return { action: 'not_found', id };
  db.prepare(
    'UPDATE reflection_opportunity SET status = ?, updated_at = ? WHERE id = ?',
  ).run(status, Date.now(), id);
  return { action: 'updated', id, status };
}

/** 机会的计数（按类型与状态），供报告用。 */
export function opportunityCounts(db) {
  return db.prepare(
    'SELECT type, status, COUNT(*) AS n FROM reflection_opportunity GROUP BY type, status',
  ).all();
}
