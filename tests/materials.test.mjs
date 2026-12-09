/**
 * 反思材料加载的测试（用户 2026-12-10 审阅第 2 条 / 第 3 条）。
 *
 * ## 守的是什么
 *
 * 1. **实践经历必须加载** —— 原来 `gatherFacts(db)` 不传 experiences
 *    ⇒ experiences 恒为空 ⇒ 反思只看到失败记录。
 * 2. **成功工作优先** —— 失败是 exceptions，成功才是"这个体系怎么运转"。
 * 3. **成败用 episode 的 outcome 判定**（事实），不是文本关键词（会误判：
 *    任何真实工作的 digest 里都记着中间失败）。
 * 4. **跨机不加载 digest** —— digest 含路径，会泄漏另一台主机的布局。
 * 5. **事件定向** —— 事件说"项目 A 完成了"，材料必须以项目 A 为主。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../store/db.mjs';
import { loadExperiences, loadExperiencesForOpportunity, sessionOutcome } from '../learner/materials.mjs';

const M = 'MACHINE-A';
const OTHER = 'MACHINE-B';

function fixture() {
  const db = openStore(':memory:', { readonly: false });
  return db;
}

/** 造一个 session + digest + 它的 episodes。 */
function addSession(db, {
  sessionId, project, machine = M, notes, learnedAt = Date.now(),
  episodes = [{ outcome: 'ok' }, { outcome: 'ok' }],
}) {
  db.prepare(
    `INSERT INTO sessions_learned(session_id, machine_id, project, learned_until,
       episodes_learned, learned_at, digest_mode, notes, learn_state)
     VALUES(?,?,?,?,?,?,'direct',?, 'understood')`,
  ).run(sessionId, machine, project, learnedAt, episodes.length, learnedAt, notes);
  for (const [i, ep] of episodes.entries()) {
    db.prepare(
      `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
         objective, attempts, result, outcome, evidence_refs, raw_bytes, signal)
       VALUES(?,?,?,?,?,?,'做 X','[]','结果',?,'[]',0,NULL)`,
    ).run(`${sessionId}#t${i + 1}`, sessionId, machine, project, learnedAt, learnedAt, ep.outcome);
  }
}

// ── 成败判定 ──────────────────────────────────────────────────────

test('sessionOutcome：用 episode 的 outcome，不是文本关键词', () => {
  assert.equal(sessionOutcome(3, 0), 'success');
  assert.equal(sessionOutcome(0, 3), 'failure');
  assert.equal(sessionOutcome(2, 1), 'mixed');
  assert.equal(sessionOutcome(1, 3), 'failure', '失败更多 ⇒ 算失败');
  assert.equal(sessionOutcome(0, 0), 'unknown');
});

test('第一版用文本关键词会误判（留作反例）', () => {
  // 一个成功完成了 36 个 turn 的 session，它的 digest 里照样写着
  // "首次尝试失败：429 code 1308" —— 因为任何真实工作都会记录中间失败。
  const notes = '完成了 36 个 turn。中间尝试失败：429 code 1308。最终交付了 3 个文件。';
  assert.ok(/失败/.test(notes), 'digest 里确实含失败字样');
  // ⇒ 用关键词会把它判成 mixed/failure，而 episode 告诉你它是 35 ok + 1 failed。
  assert.equal(sessionOutcome(35, 1), 'mixed');
});

// ── 材料加载 ──────────────────────────────────────────────────────

test('加载实践经历：session digest 会被加载', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's1', project: 'proj-a',
    notes: '完成了一个真实的功能实现，交付了 3 个文件，跑了 12 步全部成功。实现过程中调整了两次方案，最终采用更简单的做法。',
  });
  const res = loadExperiences(db, { machine_id: M, project: 'proj-a' });
  assert.equal(res.experiences.length >= 1, true, 'digest 应该被加载');
  assert.equal(res.experiences[0].source, 'session_digest');
  assert.equal(res.experiences[0].outcome, 'success');
  db.close();
});

test('成功工作排在失败之前', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's-fail', project: 'proj-a', notes: '尝试失败了，遇到限流，问题没解决，继续等。多次重试后仍然卡在同一个外部限制上，需要换个时间窗口。',
    learnedAt: Date.now() - 1000,
    episodes: [{ outcome: 'failed' }],
  });
  addSession(db, {
    sessionId: 's-ok', project: 'proj-a', notes: '成功完成了功能实现，交付了文件，跑通了全部测试。过程中发现原来的接口设计有问题，改成了更直接的调用方式。',
    learnedAt: Date.now() - 2000,
    episodes: [{ outcome: 'ok' }, { outcome: 'ok' }],
  });
  const res = loadExperiences(db, { machine_id: M, project: 'proj-a' });
  assert.equal(res.experiences.length >= 2, true);
  assert.equal(res.experiences[0].outcome, 'success', '成功必须排在前面');
  db.close();
});

test('跨机的 digest 不加载（含路径，会泄漏布局）', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's-mine', project: 'proj-a', machine: M,
    notes: '本机的工作，读了 /root/local/path 的文件，成功完成。修改了三个模块，验证了全部用例，没有遇到阻碍。',
  });
  addSession(db, {
    sessionId: 's-foreign', project: 'proj-b', machine: OTHER,
    notes: '别机的工作，读了 /other/host/secret/path 的文件，成功完成。修改了三个模块，验证了全部用例，没有遇到阻碍。',
  });
  const res = loadExperiences(db, { machine_id: M, project: 'proj-a' });
  const summaries = res.experiences.map((e) => e.summary).join('\n');
  assert.ok(!summaries.includes('/other/host/secret/path'), '跨机 digest 不能被加载');
  assert.equal(res.stats.crossMachineSkipped >= 1, true, '应该统计到被跳过的');
  db.close();
});

test('事件定向：事件相关的项目优先', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's-a', project: 'proj-a', notes: '项目 A 的工作内容，成功完成了一些事情。实现了新的导出流程，验证了结果一致，文档也一并更新了。',
    learnedAt: Date.now() - 5000,
  });
  addSession(db, {
    sessionId: 's-b', project: 'proj-b', notes: '项目 B 的工作内容，成功完成了一些事情。实现了新的导入流程，验证了结果一致，文档也一并更新了。',
    learnedAt: Date.now() - 1000,
  });
  // 事件说"项目 A 完成了" ⇒ A 的材料必须在前
  const res = loadExperiencesForOpportunity(db, {
    id: 'opp_1', type: 'project_completed', project_id: 'proj-a', summary: 'A 完成了',
  }, { machine_id: M, project: 'proj-b' });
  assert.equal(res.experiences[0].project, 'proj-a', '事件相关的项目要优先');
  db.close();
});

test('重复的 grouped digest 去重（同一段文字不该放多遍）', () => {
  const db = fixture();
  const same = 'grouped: 10 sessions; - 目标：把字幕整理为阅读稿 - 完成了整理并写入文件 - 校验了字数与格式';
  addSession(db, { sessionId: 'g1', project: 'proj-a', notes: same });
  addSession(db, { sessionId: 'g2', project: 'proj-a', notes: same });
  addSession(db, { sessionId: 'g3', project: 'proj-a', notes: same });
  const res = loadExperiences(db, { machine_id: M, project: 'proj-a' });
  const unique = new Set(res.experiences.map((e) => e.summary));
  assert.equal(unique.size, res.experiences.length, '不该有重复');
  assert.ok(res.stats.duplicates >= 2, '应该统计到被去重的');
  db.close();
});

test('成功占比有下限（失败不能占满材料）', () => {
  const db = fixture();
  for (let i = 0; i < 6; i += 1) {
    addSession(db, {
      sessionId: `f${i}`, project: 'proj-a', notes: `失败案例 ${i}：限流、报错、无法继续，重试了若干次都卡在同一个外部服务限制上。`,
      learnedAt: Date.now() - i * 1000,
      episodes: [{ outcome: 'failed' }],
    });
  }
  for (let i = 0; i < 4; i += 1) {
    addSession(db, {
      sessionId: `o${i}`, project: 'proj-a', notes: `成功案例 ${i}：完成了交付，写入了文件，验证了输出内容符合预期，没有遇到阻碍。`,
      learnedAt: Date.now() - 10000 - i * 1000,
      episodes: [{ outcome: 'ok' }, { outcome: 'ok' }],
    });
  }
  const res = loadExperiences(db, { machine_id: M, project: 'proj-a', limit: 12, successRatio: 0.6 });
  const okCount = res.experiences.filter((e) => e.outcome === 'success').length;
  const failCount = res.experiences.filter((e) => e.outcome === 'failure').length;
  assert.ok(okCount >= failCount, `成功 ${okCount} 应不少于失败 ${failCount}`);
  db.close();
});

// ── 跨机焦点边界（安全相关，必须锁死）──────────────────────────────

test('跨机的**焦点项目**材料要加载（否则这次反思没有意义）', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's-foreign-focus', project: 'g1', machine: OTHER,
    notes: 'g1 教材项目的章节编写内容，成功完成了交付并验证了输出格式符合预期',
  });
  addSession(db, {
    sessionId: 's-mine', project: 'other-proj', machine: M,
    notes: '本机别的项目的内容，成功完成了交付并验证了输出格式符合预期',
  });
  const res = loadExperiencesForOpportunity(db, {
    id: 'opp_1', type: 'project_completed', project_id: 'g1', summary: 'g1 完成了',
  }, { machine_id: M });
  const projects = res.experiences.map((e) => e.project);
  assert.ok(projects.includes('g1'), '焦点项目的跨机材料必须能看到');
  assert.equal(res.stats.crossMachineLoaded >= 1, true, '应该统计到跨机加载');
  db.close();
});

test('跨机的**非焦点**项目材料仍然挡住（那才是泄漏）', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's-foreign-other', project: 'secret-proj', machine: OTHER,
    notes: '别的机器上别的项目的内容，读了 /other/host/secret/path 成功完成了交付验证',
  });
  const res = loadExperiences(db, { machine_id: M, project: 'my-proj' });
  const joined = res.experiences.map((e) => e.summary).join('\n');
  assert.ok(!joined.includes('/other/host/secret/path'), '非焦点项目的跨机 digest 不能被加载');
  assert.equal(res.stats.crossMachineSkipped >= 1, true);
  db.close();
});

test('没有焦点时，跨机材料一律挡住', () => {
  const db = fixture();
  addSession(db, {
    sessionId: 's-foreign', project: 'proj-x', machine: OTHER,
    notes: '别的机器上的内容，读了 /other/host/path 成功完成了一些交付验证工作',
  });
  const res = loadExperiences(db, { machine_id: M, project: 'my-proj' });
  assert.equal(res.experiences.length, 0);
  db.close();
});
