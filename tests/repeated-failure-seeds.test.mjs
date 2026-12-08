/**
 * repeated_failure 种子的分组口径（2026-12-07）。
 *
 * 原实现用 `json_extract(attempts,'$[0].digest')` —— **只看第 0 个 attempt**。
 * 但失败常发生在第 3、5、8 个 attempt 上（先试别的，最后那个失败），
 * 于是同一方法的不同次失败被拆成不同组，"重复失败"根本重复不起来。
 *
 * 实测（真实库 1232 条 failed episode）：
 *   只看第 0 个 digest   →  14 组重复
 *   看任一 attempt 的 digest → 320 组重复
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { openStore } from '../store/db.mjs';
import { groupFailedByDigest, selectSeeds } from '../learner/research.mjs';

const DB = process.env.DSH_LEARNING_DB ?? '/root/.dsh-learning/learning.db';

test('失败分组包含非第 0 个 attempt 的 digest', () => {
  const db = openStore(DB, { readonly: true });
  const groups = groupFailedByDigest(db, { since: 0 });
  assert.ok(groups.size > 0, '应有失败分组');
  // 至少有一个组的 episode 的"失败 digest"不在 attempts[0] 上
  let foundNonFirst = false;
  for (const [, eps] of groups) {
    for (const ep of eps) {
      const attempts = JSON.parse(ep.attempts || '[]');
      const first = attempts[0]?.digest;
      const others = attempts.slice(1).map((a) => a?.digest).filter(Boolean);
      if (first && others.some((d) => d !== first)) { foundNonFirst = true; break; }
    }
    if (foundNonFirst) break;
  }
  assert.ok(foundNonFirst, '应存在"失败不在第 0 个 attempt"的样本——那正是原查询漏掉的');
  db.close();
});

test('repeated_failure 种子会出现（原来几乎不出场）', () => {
  const db = openStore(DB, { readonly: true });
  const seeds = selectSeeds(db, { respectHistory: false, windowDays: 90 });
  const kinds = {};
  for (const s of seeds) kinds[s.kind] = (kinds[s.kind] ?? 0) + 1;
  assert.ok((kinds.repeated_failure ?? 0) > 0,
    `repeated_failure 种子应出现，实际分布 ${JSON.stringify(kinds)}`);
  db.close();
});


test('repeated_failure 只选**真失败**（turn_end:error），不含中途 error 但最终成功', () => {
  const db = openStore(':memory:');
  const now = Date.now();
  // 一个"真失败"
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, signal, observed_at, evidence_refs)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    'sessF#t1', 'sessF', 'm1', 'p1', now, now + 100,
    '要做某件事',
    JSON.stringify([{ seq: 1, name: 'bash', digest: 'bash:aaaa', args: '{}', isError: true }]),
    '', 'failed', 'turn_end:error', now, '[]',
  );
  // 一个"中途 error 但最终成功"
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, signal, observed_at, evidence_refs)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    'sessG#t1', 'sessG', 'm1', 'p1', now, now + 100,
    '做另一件事',
    JSON.stringify([{ seq: 1, name: 'bash', digest: 'bash:aaaa', args: '{}', isError: true }]),
    '全部搞定', 'failed', 'exploration_heavy(9) errors(1)', now, '[]',
  );

  const groups = groupFailedByDigest(db, { since: 0 });
  const members = [...groups.values()].flat().map((e) => e.episode_id);
  assert.ok(members.includes('sessF#t1'), '真失败应入选');
  assert.ok(!members.includes('sessG#t1'),
    '"中途 error 但最终成功"不是失败，不该入选');
  db.close();
});
