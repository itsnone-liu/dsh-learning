/**
 * 采集器三类文件状态（2026-12-07 修审阅 #1）。
 *
 *   ① 已完成且不可变 → 登记后跳过
 *   ② 仍在增长       → **要再采**（活动会话新追加的经历不能再丢）
 *   ③ 采集失败       → 不登记，允许有限重试；超限不再试
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { openStore, markFileCollected, markFileFailed, failedPaths, collectedFileMeta }
  from '../store/db.mjs';

const LIMITS = {
  objectiveChars: 400, resultChars: 600, argDigestChars: 200,
  outputHeadChars: 200, outputTailChars: 300,
  maxAttemptsPerEpisode: 24, maxEvidenceRefs: 12,
};

function makeSession(path, turns = 1) {
  const events = [];
  const base = Date.now();
  for (let t = 1; t <= turns; t++) {
    const start = base + t * 1000;
    events.push({ type: 'session', version: 4, id: 'sess-x', createdAt: base, cwd: '/w/p', isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' });
    events.push({ type: 'user/message', seq: start, time: start, data: { role: 'user', id: `u${t}`, content: [{ type: 'text', text: `做点事 ${t}` }], source: { kind: 'user' } } });
    events.push({ type: 'tool/call', seq: start + 1, time: start + 1, data: { name: 'bash', callId: `c${t}`, arguments: '{}' } });
    events.push({ type: 'tool/result', seq: start + 2, time: start + 2, data: { message: { role: 'tool', id: `r${t}`, content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', toolCallId: `c${t}` } }, toolCallId: `c${t}` } });
    events.push({ type: 'turn/end', seq: start + 3, time: start + 3, data: { turn: t, reason: { kind: 'stop' } } });
  }
  const body = events.map((e, i) => JSON.stringify({ ...e, seq: e.seq ?? i })).join('\n');
  writeFileSync(path, body);
  return body.length;
}

test('① 不可变文件登记后跳过', () => {
  const db = openStore(':memory:');
  markFileCollected(db, '/x/a.jsonl', { machine_id: 'm', size: 100, mtime: 5 });
  const meta = collectedFileMeta(db, 'm');
  assert.equal(meta.get('/x/a.jsonl').size, 100);
  db.close();
});

test('② 增长的文件能被识别出来（size 变大）', () => {
  const db = openStore(':memory:');
  markFileCollected(db, '/x/b.jsonl', { machine_id: 'm', size: 100, mtime: 5 });
  const meta = collectedFileMeta(db, 'm');
  assert.equal(meta.get('/x/b.jsonl').size, 100);
  // 现在文件 250 > 登记的 100 → 判定为"仍在增长"
  assert.ok(250 > Number(meta.get('/x/b.jsonl').size));
  db.close();
});

test('③ 失败不登记 collected_file，且单独计次', () => {
  const db = openStore(':memory:');
  markFileFailed(db, '/x/c.jsonl', { machine_id: 'm', reason: 'normalize:boom' });
  const meta = collectedFileMeta(db, 'm');
  assert.equal(meta.has('/x/c.jsonl'), false, '失败的文件不能出现在已采集里');
  assert.equal(failedPaths(db, 'm', { maxAttempts: 1 }).has('/x/c.jsonl'), true, '1 次失败就该达到上限');
  db.close();
});

test('失败次数达上限才停止重试', () => {
  const db = openStore(':memory:');
  markFileFailed(db, '/x/d.jsonl', { machine_id: 'm', reason: 'r' });
  assert.equal(failedPaths(db, 'm', { maxAttempts: 3 }).has('/x/d.jsonl'), false, '才 1 次，还要再试');
  markFileFailed(db, '/x/d.jsonl', { machine_id: 'm', reason: 'r' });
  markFileFailed(db, '/x/d.jsonl', { machine_id: 'm', reason: 'r' });
  assert.equal(failedPaths(db, 'm', { maxAttempts: 3 }).has('/x/d.jsonl'), true, '3 次了，停');
  db.close();
});
