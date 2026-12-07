#!/usr/bin/env node
/**
 * 重新审计 active 认知集合（2026-12-07）。
 *
 * 背景：P1-1 修了"候选自证"缺陷后，**历史晋升的结论不会自动回滚**——
 * 闸门当时是坏的（after 恒为 0 → 无时间下界 → 候选自己验证自己），
 * 那些在坏闸门下升 active 的认知需要重新过一遍。
 *
 * 本脚本用**修好后**的闸门重算每个 active 认知的状态：
 * - env_fact：必须有**晚于源 episode** 的独立验证 episode
 * - procedure：confidence ≥ 0.75 且（跨 ≥2 个 session 或有后续验证）
 * - 其他 kind：按 initialStatus 的原规则
 *
 * 只读审计默认（--dry-run 是默认行为）；加 --apply 才落库。
 * 降级用 `status='candidate'` + `retired_reason` 记原因——**不删除**。
 */
import { openStore } from '../store/db.mjs';
import {
  findSourceEpisode,
  parseEvidenceRef,
  verifiedByLaterEpisode,
} from '../learner/curate.mjs';

const DB = process.env.DSH_LEARNING_DB || '/root/.dsh-learning/learning.db';
const apply = process.argv.includes('--apply');

const db = openStore(DB, { readonly: !apply });

const active = db.prepare("SELECT * FROM cognition WHERE status = 'active'").all();
console.log(`审计 ${active.length} 条 active 认知（${apply ? '落库' : '只读'}）\n`);

const downgrade = [];
const keep = [];

for (const row of active) {
  const evidence = JSON.parse(row.evidence_refs || '[]');
  const source = findSourceEpisode(db, evidence);
  const after = source?.ended_at ?? source?.started_at ?? 0;
  const sessions = [...new Set(
    evidence.map((r) => parseEvidenceRef(r).sessionId).filter(Boolean),
  )];

  const verified = (row.kind === 'env_fact' || row.kind === 'procedure')
    ? verifiedByLaterEpisode(db, { content: row.content }, {
      machine_id: row.machine_id,
      project: row.project,
      after,
      excludeEpisode: source?.episode_id ?? null,
    })
    : 0;

  // 与 initialStatus 同一套判据
  let ok = true;
  let reason = '';
  if (row.kind === 'env_fact') {
    ok = verified > 0;
    reason = ok ? '' : `无晚于源 episode（ended_at=${after}）的独立验证`;
  } else if (row.kind === 'procedure') {
    ok = row.confidence >= 0.75 && (sessions.length >= 2 || verified > 0);
    reason = ok ? '' : `未获佐证（confidence=${row.confidence}, sessions=${sessions.length}, verified=${verified}）`;
  } else if (row.kind === 'insight') {
    ok = sessions.length >= 2;
    reason = ok ? '' : `真实跨 session 数=${sessions.length}（<2）`;
  }

  if (ok) {
    keep.push(row.id);
  } else {
    downgrade.push({ id: row.id, kind: row.kind, reason, verified, sessions: sessions.length });
  }
}

console.log(`✓ 仍站得住：${keep.length} 条`);
console.log(`↓ 需降级为 candidate：${downgrade.length} 条\n`);
for (const d of downgrade) {
  console.log(`  ${d.id}  [${d.kind}]  ${d.reason}`);
}

if (!apply) {
  console.log('\n（只读模式。加 --apply 落库。）');
} else {
  for (const d of downgrade) {
    db.prepare(
      "UPDATE cognition SET status='candidate', retired_reason=?, updated_at=? WHERE id=?",
    ).run(`re-audit 2026-12-07: ${d.reason}`, Date.now(), d.id);
    db.prepare(
      "INSERT INTO stage_event(episode_id,cognition_id,stage,signal,value,at) VALUES(NULL,?,?,?,?,?)",
    ).run(d.id, 'reaudit', 'downgraded_to_candidate', 1, Date.now());  }
  console.log(`\n已落库：${downgrade.length} 条降级为 candidate（retired_reason 记原因，未删除）。`);
}
