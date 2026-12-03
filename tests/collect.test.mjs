import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore, scopeVisible, searchCognition, insertCognition } from '../store/db.mjs';
import { runCollect } from '../collector/collect.mjs';

const LIMITS = {
  objectiveChars: 400, resultChars: 600, argDigestChars: 200,
  outputHeadChars: 120, outputTailChars: 80, maxAttemptsPerEpisode: 24, maxEvidenceRefs: 12,
};

function zstdWrite(path, text) {
  writeFileSync(path, execFileSync('zstd', ['-q', '-c'], { input: Buffer.from(text) }));
}

/** A tiny but structurally faithful session: header, turn, 2 calls (1 failing), end. */
function buildFixture(root, sessionId = 'session-test-1') {
  const dir = join(root, '--root-ws-demo--', sessionId);
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: 'session', id: sessionId, cwd: '/root/ws/demo', createdAt: 1_000 },
    { type: 'turn/start', seq: 0, time: 1_001, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 1_002, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '找到课件工程在哪' }] } },
    // injected runtime context must NOT become the objective
    { type: 'user/message', seq: 2, time: 1_003, data: { role: 'user', source: { kind: 'plugin:x' }, content: [{ type: 'text', text: 'Current runtime context. ...' }] } },
    { type: 'tool/call', seq: 3, time: 1_010, data: { turn: 1, step: 1, callId: 'c1', name: 'glob', arguments: '{"pattern":"**/*.md"}' } },
    {
      type: 'tool/result', seq: 4, time: 1_011,
      data: {
        turn: 1, step: 1,
        message: {
          role: 'tool', isError: true, source: { kind: 'tool', callId: 'c1' },
          content: [{ type: 'tool-result', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'no files found' }] }],
        },
        meta: { cwd: '/root/ws/demo' },
      },
    },
    { type: 'tool/call', seq: 5, time: 1_020, data: { turn: 1, step: 2, callId: 'c2', name: 'bash', arguments: '{"command":"ls /root/ws/courseware"}' } },
    {
      type: 'tool/result', seq: 6, time: 1_021,
      data: {
        turn: 1, step: 2,
        message: {
          role: 'tool', isError: false, source: { kind: 'tool', callId: 'c2' },
          content: [{ type: 'tool-result', toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'pipeline/\ndocs/\n' }] }],
        },
        meta: { cwd: '/root/ws/courseware' },
      },
    },
    { type: 'assistant/message', seq: 7, time: 1_030, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '课件工程在 /root/ws/courseware' }] } } },
    { type: 'turn/end', seq: 8, time: 1_040, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  zstdWrite(join(dir, 'session.v4.jsonl.zstd'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { root, dir };
}

test('collect lands one episode per turn and ignores injected messages', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-collect-'));
  const { root } = buildFixture(join(tmp, 'sessions'));
  const db = openStore(join(tmp, 'l.db'));
  const stats = runCollect(db, { roots: [root], limits: LIMITS, machine: 'm1' });
  assert.equal(stats.inserted, 1);
  const ep = db.prepare('SELECT * FROM episode').get();
  assert.equal(ep.objective, '找到课件工程在哪');
  assert.equal(ep.project, 'demo');
  assert.equal(ep.machine_id, 'm1');
  assert.equal(ep.outcome, 'failed', 'a turn with a failing call must not read as ok');
  const attempts = JSON.parse(ep.attempts);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].isError, true);
  assert.equal(attempts[1].isError, false);
  assert.ok(JSON.parse(ep.evidence_refs).length >= 3);
  assert.match(ep.signal ?? '', /multi_fail|cwd_changed|repeat/);
});

test('collect is idempotent: a second pass inserts nothing', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-collect-'));
  const { root } = buildFixture(join(tmp, 'sessions'));
  const db = openStore(join(tmp, 'l.db'));
  runCollect(db, { roots: [root], limits: LIMITS, machine: 'm1' });
  const second = runCollect(db, { roots: [root], limits: LIMITS, machine: 'm1' });
  assert.equal(second.inserted, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM episode').get().n, 1);
});

test('credentials inside traces are redacted before storage', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-collect-'));
  const root = join(tmp, 'sessions');
  const dir = join(root, '--root-ws-demo--', 'session-secret');
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: 'session', id: 'session-secret', cwd: '/root/ws/demo', createdAt: 1 },
    { type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 3, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'export DASHSCOPE_API_KEY=sk-sp-abcdefgh12345678 then run' }] } },
    { type: 'turn/end', seq: 2, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  zstdWrite(join(dir, 'session.v4.jsonl.zstd'), events.map((e) => JSON.stringify(e)).join('\n'));
  const db = openStore(join(tmp, 'l.db'));
  runCollect(db, { roots: [root], limits: LIMITS, machine: 'm1' });
  const ep = db.prepare('SELECT objective FROM episode').get();
  assert.ok(!ep.objective.includes('sk-sp-'), `secret survived: ${ep.objective}`);
  assert.ok(ep.objective.includes('REDACTED'));
});

test('scope visibility is a hard machine/project boundary', () => {
  const row = { scope: 'project', machine_id: 'm1', project: 'demo' };
  assert.equal(scopeVisible(row, { machine_id: 'm1', project: 'demo' }), true);
  assert.equal(scopeVisible(row, { machine_id: 'm1', project: 'other' }), false);
  assert.equal(scopeVisible(row, { machine_id: 'm2', project: 'demo' }), false, 'cross-machine leak');
  assert.equal(scopeVisible({ scope: 'machine', machine_id: 'm2', project: null }, { machine_id: 'm1' }), false);
  assert.equal(scopeVisible({ scope: 'user' }, { machine_id: 'm9', project: 'x' }), true);
});

test('searchCognition finds a Chinese record through bigram FTS', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-fts-'));
  const db = openStore(join(tmp, 'l.db'));
  insertCognition(db, {
    id: 'c1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程在 /root/ws/courseware，不在默认工作目录', evidence_refs: '[]',
    status: 'active', confidence: 0.9,
  });
  insertCognition(db, {
    id: 'c2', kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
    content: '网格布局间距调整要用 rem', evidence_refs: '[]', status: 'active',
  });
  const hits = searchCognition(db, '课件工程在哪', { machine_id: 'm1' });
  assert.equal(hits[0]?.id, 'c1');
  assert.ok(!hits.some((h) => h.id === 'c2'));
});