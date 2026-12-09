/**
 * 访问权限与适用范围的分离（用户 2026-12-10 评审 P1 第 6 条）。
 *
 * ## 问题
 *
 * `memory_get` 按 id 直接读，别的机器/项目的认知**照样返回完整正文**，
 * 只附一条"作用域不匹配"的提醒 ⇒ 作用域限制当时只是**适用性提醒**，
 * 不是**访问隔离**。
 *
 * ## 两个概念
 *
 * | 概念 | 含义 | 谁判 |
 * |---|---|---|
 * | **访问权限** | 有没有权读正文 | `decideAccess` |
 * | **适用范围** | 是否适用于当前环境 | `scopeVisible` |
 *
 * "无权读"绝不等于"不适用"，也不等于"不适用"就"无权读"——
 * 跨项目的 methodology 必须能读到，否则迁移性就被掐死了。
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
  openStore, insertCognition, searchCognition, getCognition, cognitionNeighbors,
  decideAccess, scopeVisible, TRANSFERABLE_KINDS, LOCAL_KINDS, addRelation,
} from '../store/db.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli', 'memory.mjs');
const M = 'MACHINE-A';
const P = 'proj-x';

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-ac-'));
  const db = openStore(join(tmp, 'l.db'));
  return { db, dbPath: join(tmp, 'l.db') };
}

function add(db, rec) {
  insertCognition(db, {
    evidence_refs: '[]', confidence: 0.8, status: 'active', ...rec,
  });
  return rec.id;
}

// ── decideAccess：机器边界 ────────────────────────────────────────

test('别的机器的 env_fact：拒读（会泄漏那台主机的布局）', () => {
  const row = { id: 'c1', kind: 'env_fact', scope: 'project', machine_id: 'MACHINE-B', project: 'p' };
  const res = decideAccess(row, { machine_id: M, project: P });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'foreign_machine_env_fact');
});

test('别的机器的可迁移认识：可读（这正是迁移性的来源）', () => {
  for (const kind of TRANSFERABLE_KINDS) {
    const row = { id: 'c1', kind, scope: 'project', machine_id: 'MACHINE-B', project: 'p' };
    const res = decideAccess(row, { machine_id: M, project: P });
    assert.equal(res.allowed, true, `${kind} 应该可读`);
  }
});

test('同机的 machine 级：可读', () => {
  const row = { id: 'c1', kind: 'env_fact', scope: 'machine', machine_id: M, project: null };
  assert.equal(decideAccess(row, { machine_id: M, project: P }).allowed, true);
});

test('user 级：全局可读', () => {
  const row = { id: 'c1', kind: 'preference', scope: 'user', machine_id: null, project: null };
  assert.equal(decideAccess(row, { machine_id: M, project: P }).allowed, true);
});

// ── decideAccess：项目边界 ────────────────────────────────────────

test('同机同项目的 env_fact：可读', () => {
  const row = { id: 'c1', kind: 'env_fact', scope: 'project', machine_id: M, project: P };
  assert.equal(decideAccess(row, { machine_id: M, project: P }).allowed, true);
});

test('同机跨项目的 methodology：可读（迁移性）', () => {
  const row = { id: 'c1', kind: 'methodology', scope: 'project', machine_id: M, project: 'other' };
  const res = decideAccess(row, { machine_id: M, project: P });
  assert.equal(res.allowed, true);
  assert.equal(res.reason, 'cross_project_transferable');
});

test('同机跨项目的 env_fact：拒读', () => {
  const row = { id: 'c1', kind: 'env_fact', scope: 'project', machine_id: M, project: 'other' };
  const res = decideAccess(row, { machine_id: M, project: P });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, 'other_project');
});

// ── restricted ────────────────────────────────────────────────────

test('restricted：默认拒读', () => {
  const row = {
    id: 'c1', kind: 'insight', scope: 'machine', machine_id: M, project: null,
    access_level: 'restricted',
  };
  const res = decideAccess(row, { machine_id: M, project: P });
  assert.equal(res.allowed, false);
  assert.match(res.reason, /^restricted:/);
});

test('restricted：显式授权后可读', () => {
  const row = {
    id: 'c1', kind: 'insight', scope: 'machine', machine_id: M, project: null,
    access_level: 'restricted',
  };
  assert.equal(decideAccess(row, { machine_id: M, project: P, allowRestricted: true }).allowed, true);
  assert.equal(
    decideAccess(row, { machine_id: M, project: P, restrictedIds: ['c1'] }).allowed,
    true, '白名单也算授权',
  );
});

// ── 权限与适用范围的分离 ──────────────────────────────────────────

test('可读 ≠ 适用：跨项目 methodology 可读但 scope_visible=false', () => {
  const row = {
    id: 'c1', kind: 'methodology', scope: 'project', machine_id: M, project: 'other',
  };
  assert.equal(decideAccess(row, { machine_id: M, project: P }).allowed, true, '可读');
  assert.equal(scopeVisible(row, { machine_id: M, project: P }), false, '但不适用');
});

test('LOCAL_KINDS 与 TRANSFERABLE_KINDS 不重叠', () => {
  for (const k of LOCAL_KINDS) {
    assert.equal(TRANSFERABLE_KINDS.has(k), false, `${k} 不能同时是本地事实和可迁移认识`);
  }
});

// ── 搜索与邻居展开 ────────────────────────────────────────────────

test('搜索：别的机器的 env_fact 不出现', () => {
  const { db } = fixture();
  add(db, {
    id: 'cog_other', kind: 'env_fact', scope: 'project', machine_id: 'MACHINE-B', project: 'p',
    content: '课件工程根目录在 /other/machine/courseware',
  });
  add(db, {
    id: 'cog_mine', kind: 'env_fact', scope: 'project', machine_id: M, project: P,
    content: '课件工程根目录在 /root/ws/courseware',
  });
  const rows = searchCognition(db, '课件 工程 根目录', { machine_id: M, project: P, limit: 20 });
  assert.ok(!rows.some((r) => r.id === 'cog_other'), '别机的 env_fact 不该被搜出来');
  assert.ok(rows.some((r) => r.id === 'cog_mine'));
  db.close();
});

test('搜索：别的机器的可迁移认识可以出现（带作用域信息）', () => {
  const { db } = fixture();
  add(db, {
    id: 'cog_meth', kind: 'methodology', scope: 'project', machine_id: 'MACHINE-B', project: 'p',
    content: '可迁移的方法：先复算分块数再判断折叠是否完整',
  });
  const rows = searchCognition(db, '可迁移 方法 分块 折叠', { machine_id: M, project: P, limit: 20 });
  const hit = rows.find((r) => r.id === 'cog_meth');
  assert.ok(hit, '可迁移认识应该能被搜到');
  assert.equal(hit.machine_id, 'MACHINE-B', '必须带作用域信息，让模型知道它来自别处');
  db.close();
});

test('邻居展开：不可读的邻居只给 id，正文隐去', () => {
  const { db } = fixture();
  add(db, {
    id: 'cog_readable', kind: 'insight', scope: 'machine', machine_id: M, project: null,
    content: '可读的一条',
  });
  add(db, {
    id: 'cog_secret', kind: 'env_fact', scope: 'project', machine_id: 'MACHINE-B', project: 'p',
    content: '别的机器的路径 /secret/path',
  });
  addRelation(db, {
    src_id: 'cog_readable', dst_id: 'cog_secret', relation: 'supports', weight: 0.9, basis: 'x',
  });
  const nb = cognitionNeighbors(db, 'cog_readable', {
    accessCtx: { machine_id: M, project: P },
  });
  assert.equal(nb.length, 1);
  assert.equal(nb[0].denied, true);
  assert.equal(nb[0].node.id, 'cog_secret');
  assert.equal(nb[0].node.content, null, '不可读的邻居不能带正文');
  db.close();
});

test('邻居展开：没有 accessCtx 时不拦（保持旧行为）', () => {
  const { db } = fixture();
  add(db, {
    id: 'cog_a', kind: 'insight', scope: 'machine', machine_id: M, project: null,
    content: 'a',
  });
  add(db, {
    id: 'cog_b', kind: 'insight', scope: 'machine', machine_id: 'MACHINE-B', project: 'p',
    content: 'b 的正文',
  });
  addRelation(db, {
    src_id: 'cog_a', dst_id: 'cog_b', relation: 'supports', weight: 0.9, basis: 'x',
  });
  const nb = cognitionNeighbors(db, 'cog_a');
  assert.equal(nb[0].denied, false);
  assert.ok(nb[0].node.content);
  db.close();
});

// ── CLI 层 ────────────────────────────────────────────────────────

function cli(dbPath, args) {
  return JSON.parse(execFileSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_LEARNING_DB: dbPath },
    maxBuffer: 1 << 20,
  }));
}

test('CLI get：别机的 env_fact 只返回元信息，不给正文', () => {
  const { dbPath, db } = fixture();
  add(db, {
    id: 'cog_secret', kind: 'env_fact', scope: 'project', machine_id: 'MACHINE-B', project: 'p',
    content: '别的机器的秘密路径 /secret/path',
  });
  db.close();
  const out = cli(dbPath, ['get', 'cog_secret', '--machine', M, '--project', P]);
  assert.equal(out.ok, true);
  assert.equal(out.denied, true);
  assert.equal(out.reason, 'foreign_machine_env_fact');
  assert.equal(out.item.content, undefined, '正文必须不给');
  assert.ok(!JSON.stringify(out).includes('/secret/path'), '输出里不能出现正文内容');
});

test('CLI get：restricted 也拒读', () => {
  const { dbPath, db } = fixture();
  add(db, {
    id: 'cog_r', kind: 'insight', scope: 'machine', machine_id: M, project: null,
    content: '这是私有资料', access_level: 'restricted',
  });
  db.close();
  const out = cli(dbPath, ['get', 'cog_r', '--machine', M, '--project', P]);
  assert.equal(out.denied, true);
  assert.match(out.reason, /^restricted:/);
  assert.ok(!JSON.stringify(out).includes('这是私有资料'));
});

test('CLI get：可读但不适用的，照常给正文 + 适用范围提示', () => {
  const { dbPath, db } = fixture();
  add(db, {
    id: 'cog_meth', kind: 'methodology', scope: 'project', machine_id: M, project: 'other',
    content: '跨项目的方法：先复算分块数',
  });
  db.close();
  const out = cli(dbPath, ['get', 'cog_meth', '--machine', M, '--project', P]);
  assert.equal(out.ok, true);
  assert.ok(out.item.content, '可读就该给正文');
  assert.equal(out.scope_visible_here, false, '但不适用');
  assert.match(out.note, /适用范围/);
});
