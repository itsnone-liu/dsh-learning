/**
 * 统一查询入口（`memory.search` / `memory.get` 的进程侧）测试。
 *
 * 守的是文档 §3.3 的约束和 §3.4 的"同一个入口，不同默认策略"：
 *   - 默认只给 active；研究/审计显式放宽时**必须带着状态标识**
 *   - 作用域过滤不能泄漏别的机器/项目
 *   - 类型提示是**可选过滤**，不是强制二选一
 *   - 空结果明确为空，不用无关内容填充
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
  openStore, insertCognition, searchCognition, getCognition, cognitionNeighbors, addRelation,
} from '../store/db.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli', 'memory.mjs');
const M = 'MACHINE-A';
const P = 'proj-x';

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-mem-'));
  const db = openStore(join(tmp, 'l.db'));
  return { db, dbPath: join(tmp, 'l.db') };
}

function add(db, rec) {
  insertCognition(db, {
    evidence_refs: '[]', confidence: 0.8, status: 'active', ...rec,
  });
  return rec.id;
}

function seed(db) {
  add(db, {
    id: 'cog_a1', kind: 'env_fact', scope: 'project', machine_id: M, project: P,
    content: '课件工程根目录在 /root/ws/courseware，构建脚本是 build.sh',
  });
  add(db, {
    id: 'cog_a2', kind: 'insight', scope: 'project', machine_id: M, project: P,
    content: '课件排版的核心是把分镜当表示空间转换，而不是顺序任务',
  });
  add(db, {
    id: 'cog_a3', kind: 'env_fact', scope: 'project', machine_id: M, project: P,
    content: '课件构建曾经因为缺 node 依赖失败，先 npm i',
    status: 'candidate',
  });
  add(db, {
    id: 'cog_other', kind: 'env_fact', scope: 'project', machine_id: 'MACHINE-B', project: 'proj-y',
    content: '课件工程根目录在 /other/machine/courseware（另一台机器）',
  });
  add(db, {
    id: 'cog_user', kind: 'preference', scope: 'user', machine_id: null, project: null,
    content: '用户希望课件正文每章 3400-4200 字',
  });
}

// ── 默认只给 active ────────────────────────────────────────────────

test('默认只返回 active —— 候选认识不能被当事实用', () => {
  const { db } = fixture();
  seed(db);
  const rows = searchCognition(db, '课件', { machine_id: M, project: P });
  assert.ok(rows.length >= 2);
  for (const r of rows) assert.equal(r.status, 'active');
  assert.ok(!rows.some((r) => r.id === 'cog_a3'), 'candidate 不该出现在默认结果里');
});

test('显式放宽 statuses 时能查到候选，且状态随之返回', () => {
  const { db } = fixture();
  seed(db);
  const rows = searchCognition(db, '课件 依赖 失败', {
    machine_id: M, project: P, statuses: ['active', 'candidate'],
  });
  const cand = rows.find((r) => r.id === 'cog_a3');
  assert.ok(cand, '放宽后应该能查到 candidate');
  assert.equal(cand.status, 'candidate', '必须带着状态标识返回');
});

// ── 作用域 ────────────────────────────────────────────────────────

test('作用域过滤：看不到别的机器的 project 认知', () => {
  const { db } = fixture();
  seed(db);
  const rows = searchCognition(db, '课件 工程 根目录', { machine_id: M, project: P, limit: 20 });
  assert.ok(!rows.some((r) => r.id === 'cog_other'), '不能泄漏别的机器');
});

test('user scope 在哪儿都可见（跨机器偏好）', () => {
  const { db } = fixture();
  seed(db);
  const rows = searchCognition(db, '课件 正文 字数', { machine_id: M, project: P, limit: 20 });
  assert.ok(rows.some((r) => r.id === 'cog_user'));
});

// ── 类型提示是可选过滤 ────────────────────────────────────────────

test('不传 kinds 时事实和抽象一起返回（不强制二选一）', () => {
  const { db } = fixture();
  seed(db);
  const rows = searchCognition(db, '课件', { machine_id: M, project: P, limit: 20 });
  const kinds = new Set(rows.map((r) => r.kind));
  assert.ok(kinds.has('env_fact') || kinds.has('insight'),
    '同一入口应该能同时返回不同类型的认知');
});

test('kinds 过滤生效', () => {
  const { db } = fixture();
  seed(db);
  const rows = searchCognition(db, '课件', { machine_id: M, project: P, kinds: ['insight'], limit: 20 });
  assert.ok(rows.length >= 1);
  for (const r of rows) assert.equal(r.kind, 'insight');
});

// ── get / relations ──────────────────────────────────────────────

test('getCognition 返回完整记录 + 解析好的证据引用', () => {
  const { db } = fixture();
  add(db, {
    id: 'cog_ev', kind: 'env_fact', scope: 'project', machine_id: M, project: P,
    content: '根目录在 /root/ws/courseware',
    evidence_refs: JSON.stringify(['session-abc:3', 'session-def:7']),
  });
  const row = getCognition(db, 'cog_ev');
  assert.equal(row.id, 'cog_ev');
  assert.deepEqual(row.evidence_refs, ['session-abc:3', 'session-def:7']);
  assert.equal(getCognition(db, 'cog_nope'), null);
});

test('cognitionNeighbors 返回对端摘要，跳过悬空边', () => {
  const { db } = fixture();
  seed(db);
  addRelation(db, {
    src_id: 'cog_a1', dst_id: 'cog_a2', relation: 'supports', weight: 0.9, basis: '同一时刻',
  });
  addRelation(db, {
    src_id: 'cog_a1', dst_id: 'cog_ghost', relation: 'tensions', weight: 0.5, basis: 'x',
  });
  const nb = cognitionNeighbors(db, 'cog_a1');
  assert.equal(nb.length, 1, '悬空边（对端不存在）不该返回');
  assert.equal(nb[0].relation, 'supports');
  assert.equal(nb[0].node.id, 'cog_a2');
  assert.ok(nb[0].node.content, '要带对端摘要，不能只给 id');
});

// ── CLI 层：位置参数不能被 flag 的值污染 ──────────────────────────

test('CLI：query 不会被 --machine/--project 的值污染', () => {
  const { dbPath, db } = fixture();
  seed(db);
  db.close();
  const out = JSON.parse(execFileSync(process.execPath, [
    CLI, 'search', '课件 根目录',
    '--machine', M, '--project', P, '--chars', '300',
  ], { encoding: 'utf8', env: { ...process.env, DSH_LEARNING_DB: dbPath }, maxBuffer: 1 << 20 }));
  assert.equal(out.ok, true);
  assert.equal(out.query, '课件 根目录', `query 被污染了: ${out.query}`);
  assert.equal(out.scope.machine, M);
  assert.equal(out.scope.project, P);
});

test('CLI：空结果给出 next_hint，而不是硬塞内容', () => {
  const { dbPath, db } = fixture();
  seed(db);
  db.close();
  const out = JSON.parse(execFileSync(process.execPath, [
    CLI, 'search', '量子纠缠拓扑绝缘体', '--machine', M,
  ], { encoding: 'utf8', env: { ...process.env, DSH_LEARNING_DB: dbPath }, maxBuffer: 1 << 20 }));
  assert.equal(out.total, 0);
  assert.ok(out.next_hint.includes('没命中') || out.next_hint.includes('空结果'));
});

test('CLI：get 不存在的 id 返回 ok:false', () => {
  const { dbPath, db } = fixture();
  db.close();
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, [CLI, 'get', 'cog_nope'], {
      encoding: 'utf8', env: { ...process.env, DSH_LEARNING_DB: dbPath }, maxBuffer: 1 << 20,
    });
  } catch (e) {
    stdout = String(e.stdout ?? '');
  }
  const out = JSON.parse(stdout);
  assert.equal(out.ok, false);
  assert.match(out.error, /没有这个 id/);
});