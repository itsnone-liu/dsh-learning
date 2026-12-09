/**
 * 认知线索（方案 §5-2）的存储与 CLI 测试。
 *
 * 守的是三条边界：
 *
 * 1. **线索不是认知**。它进 `cognition_note` 表，**不进 cognition**——
 *    所以它永远不会出现在召回注入里，也不会被当成已成立的认识。
 * 2. **作用域不能泄漏**。别的机器/项目的线索模型看不到。
 * 3. **幂等**。同一个联想反复被提出 ⇒ 强化计数，不产生第二行。
 *
 * 还有一条容易漏的：状态机只允许**向前**（或 deferred → pending 的复活）。
 * merged → pending 必须被拒绝，否则已经吸收进认知的线索会重新进入研究队列，
 * 形成循环。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import {
  openStore, insertNote, listNotes, getNote, updateNoteStatus, noteCounts, noteScopeVisible,
} from '../store/db.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli', 'note.mjs');
const M = 'MACHINE-A';
const P = 'proj-x';

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-note-'));
  const db = openStore(join(tmp, 'l.db'));
  return { db, dbPath: join(tmp, 'l.db') };
}

// ── 存储 ──────────────────────────────────────────────────────────

test('线索写进自己的表，不进 cognition 表', () => {
  const { db } = fixture();
  insertNote(db, {
    machine_id: M, project: P,
    question: '为什么第 1 步没有记忆',
    content: 'query 读 surface，而用户消息还没落盘',
  });
  const notes = db.prepare('SELECT COUNT(*) AS n FROM cognition_note').get().n;
  const cog = db.prepare('SELECT COUNT(*) AS n FROM cognition').get().n;
  assert.equal(notes, 1);
  assert.equal(cog, 0, '线索不能变成一条认知（它只是研究材料）');
  db.close();
});

test('同一联想反复提出 ⇒ 强化计数，不产生第二行', () => {
  const { db } = fixture();
  const rec = {
    machine_id: M, project: P,
    question: '为什么第 1 步没有记忆',
    content: 'query 读 surface，而用户消息还没落盘',
  };
  const a = insertNote(db, rec);
  const b = insertNote(db, rec);
  const c = insertNote(db, rec);
  assert.equal(a.action, 'inserted');
  assert.equal(b.action, 'reinforced');
  assert.equal(c.count, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cognition_note').get().n, 1);
  db.close();
});

test('强化时相关引用取并集，不覆盖', () => {
  const { db } = fixture();
  const base = {
    machine_id: M, project: P,
    question: 'q', content: 'c',
  };
  insertNote(db, { ...base, related_refs: ['cog_a'] });
  insertNote(db, { ...base, related_refs: ['cog_b'] });
  const row = db.prepare('SELECT related_refs FROM cognition_note').get();
  const refs = JSON.parse(row.related_refs);
  assert.deepEqual(refs.sort(), ['cog_a', 'cog_b']);
  db.close();
});

test('问题或简述为空 ⇒ 拒绝写入', () => {
  const { db } = fixture();
  assert.throws(() => insertNote(db, { machine_id: M, content: 'x' }), /question/);
  assert.throws(() => insertNote(db, { machine_id: M, question: 'q' }), /content/);
  db.close();
});

test('作用域：看不到别的机器的线索', () => {
  const { db } = fixture();
  insertNote(db, {
    machine_id: 'MACHINE-B', project: 'proj-y',
    question: '别处的线索', content: '别的机器上的',
  });
  const rows = listNotes(db, { machine_id: M, project: P });
  assert.equal(rows.length, 0, '不能泄漏别的机器');
  db.close();
});

test('作用域：同机不同项目也看不到（project 级线索）', () => {
  const { db } = fixture();
  insertNote(db, { machine_id: M, project: 'proj-y', question: 'q', content: 'c' });
  const rows = listNotes(db, { machine_id: M, project: P });
  assert.equal(rows.length, 0);
  db.close();
});

test('作用域：machine_id 为空 = user 级，全局可见', () => {
  const { db } = fixture();
  insertNote(db, { machine_id: '', project: null, question: 'q', content: 'c' });
  const rows = listNotes(db, { machine_id: M, project: P });
  assert.equal(rows.length, 1);
  db.close();
});

// ── 状态机 ────────────────────────────────────────────────────────

test('默认只列 pending —— 已处理的线索不是新材料', () => {
  const { db } = fixture();
  const rec = { machine_id: M, project: P, question: 'q', content: 'c' };
  const a = insertNote(db, rec);
  insertNote(db, { ...rec, question: 'q2', content: 'c2' });
  assert.equal(listNotes(db, { machine_id: M, project: P }).length, 2);
  updateNoteStatus(db, a.id, 'merged', { merged_into: 'cog_x' });
  const rows = listNotes(db, { machine_id: M, project: P });
  assert.equal(rows.length, 1, '已合并的线索不该再进材料');
  db.close();
});

test('merged 是终态：不能复活回 pending（否则循环）', () => {
  const { db } = fixture();
  const a = insertNote(db, { machine_id: M, project: P, question: 'q', content: 'c' });
  updateNoteStatus(db, a.id, 'merged', { merged_into: 'cog_x' });
  const res = updateNoteStatus(db, a.id, 'pending');
  assert.equal(res.action, 'refused');
  assert.equal(res.reason, 'merged_is_final');
  assert.equal(getNote(db, a.id).status, 'merged');
  db.close();
});

test('deferred 可以复活（材料可能又出现了）', () => {
  const { db } = fixture();
  const rec = { machine_id: M, project: P, question: 'q', content: 'c' };
  const a = insertNote(db, rec);
  updateNoteStatus(db, a.id, 'deferred');
  assert.equal(getNote(db, a.id).status, 'deferred');
  const b = insertNote(db, rec);
  assert.equal(b.action, 'inserted');
  assert.equal(getNote(db, a.id).status, 'pending', '重新提出 ⇒ 复活');
  db.close();
});

test('已合并的线索被重新写入时不会退回 pending', () => {
  const { db } = fixture();
  const rec = { machine_id: M, project: P, question: 'q', content: 'c' };
  const a = insertNote(db, rec);
  updateNoteStatus(db, a.id, 'merged', { merged_into: 'cog_x' });
  const b = insertNote(db, rec);
  assert.equal(b.action, 'merged');
  assert.equal(getNote(db, a.id).status, 'merged');
  db.close();
});

test('noteScopeVisible：user 级全局可见，machine 级限本机', () => {
  assert.equal(noteScopeVisible({ machine_id: '', project: null }, { machine_id: M, project: P }), true);
  assert.equal(noteScopeVisible({ machine_id: M, project: P }, { machine_id: M, project: P }), true);
  assert.equal(noteScopeVisible({ machine_id: M, project: P }, { machine_id: 'OTHER', project: P }), false);
});

// ── CLI ───────────────────────────────────────────────────────────

function cli(dbPath, args) {
  return JSON.parse(execFileSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_LEARNING_DB: dbPath },
    maxBuffer: 1 << 20,
  }));
}

test('CLI add：写入并返回 id', () => {
  const { dbPath, db } = fixture();
  db.close();
  const out = cli(dbPath, [
    'add', '--question', '为什么第 1 步没有记忆', '--content', 'query 读 surface',
    '--machine', M, '--project', P, '--related', 'cog_a,ep_1',
  ]);
  assert.equal(out.ok, true);
  assert.equal(out.action, 'inserted');
  assert.match(out.id, /^note_/);
});

test('CLI add：位置参数不会被 flag 的值污染', () => {
  const { dbPath, db } = fixture();
  db.close();
  const out = cli(dbPath, [
    'add', '--question', 'q q', '--content', 'c c', '--machine', M, '--project', P,
  ]);
  assert.equal(out.ok, true);
  const list = cli(dbPath, ['list', '--machine', M, '--project', P]);
  assert.equal(list.items[0].question, 'q q');
  assert.equal(list.items[0].content, 'c c');
});

test('CLI list：返回线索与计数', () => {
  const { dbPath, db } = fixture();
  db.close();
  cli(dbPath, ['add', '--question', 'q1', '--content', 'c1', '--machine', M, '--project', P]);
  cli(dbPath, ['add', '--question', 'q2', '--content', 'c2', '--machine', M, '--project', P]);
  const out = cli(dbPath, ['list', '--machine', M, '--project', P]);
  assert.equal(out.ok, true);
  assert.equal(out.total, 2);
  assert.equal(out.counts.find((c) => c.status === 'pending').n, 2);
});

test('CLI get：不存在的 id 返回 ok:false', () => {
  const { dbPath, db } = fixture();
  db.close();
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, [CLI, 'get', 'note_nope'], {
      encoding: 'utf8', env: { ...process.env, DSH_LEARNING_DB: dbPath },
    });
  } catch (e) {
    stdout = String(e.stdout ?? '');
  }
  const out = JSON.parse(stdout);
  assert.equal(out.ok, false);
  assert.match(out.error, /没有这个 id/);
});

test('CLI status：merged 之后不能改回 pending', () => {
  const { dbPath, db } = fixture();
  db.close();
  const added = cli(dbPath, ['add', '--question', 'q', '--content', 'c', '--machine', M, '--project', P]);
  cli(dbPath, ['status', added.id, 'merged', '--merged-into', 'cog_x']);
  const refused = cli(dbPath, ['status', added.id, 'pending']);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'merged_is_final');
});
