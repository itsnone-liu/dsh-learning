import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseObserver, parseReflector, parseEvidence } from '../learner/parse.mjs';
import { initialStatus, applyCandidate, extractProbe, cognitionId, enforceCapacity, reevaluateCandidates } from '../learner/curate.mjs';
import { openStore, insertCognition } from '../store/db.mjs';
import { recall, logShadow } from '../recall/recall.mjs';

test('observer parser accepts a well-formed line', () => {
  const { candidates } = parseObserver('CAND | env_fact | machine | 0.84 | 课件工程在 /root/ws/courseware | s1:12,s1:30');
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].evidence, ['s1:12', 's1:30']);
});

test('observer parser drops malformed lines individually, not the batch', () => {
  const text = [
    'Sure! Here is what I found:',                 // preamble
    'CAND | weird_kind | machine | 0.9 | x y z w | s1:1',
    'CAND | lesson | nowhere | 0.9 | content here | s1:1',
    'CAND | lesson | machine | high | content here | s1:1',
    'CAND | lesson | machine | 0.8 | good one here | no-evidence',
    'CAND | lesson | machine | 0.8 | 这条是好的经验教训 | s1:7',
  ].join('\n');
  const { candidates, rejected } = parseObserver(text);
  assert.equal(candidates.length, 1);
  assert.equal(rejected.length, 5);
  assert.ok(rejected.some((r) => r.reason === 'bad_kind:weird_kind'));
  assert.ok(rejected.some((r) => r.reason === 'no_evidence'));
});

test('observer parser accepts the TURN-header evidence shape (#tN)', () => {
  const { candidates, rejected } = parseObserver(
    'CAND | lesson | project | 0.85 | 子代理不能再派子代理 | session-abc-123#t4, session-def-456#t1',
  );
  assert.equal(rejected.length, 0);
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].evidence, ['session-abc-123#t4', 'session-def-456#t1']);

  const mixed = parseObserver('CAND | lesson | project | 0.7 | 模型混用了冒号和 t | session-xyz:t2');
  assert.equal(mixed.rejected.length, 0);
  assert.deepEqual(mixed.candidates[0].evidence, ['session-xyz#t2']);
});

test('a pipe inside the content does not shift the evidence field', () => {
  const { candidates, rejected } = parseObserver(
    'CAND | lesson | machine | 0.6 | 报错 "UNKNOWN | stream is not async iterable" 时重试 spawn 可恢复 | s1:1',
  );
  assert.equal(rejected.length, 0);
  assert.equal(candidates.length, 1);
  assert.match(candidates[0].content, /UNKNOWN \| stream/);
  assert.deepEqual(candidates[0].evidence, ['s1:1']);
});

test('NONE is recognised as an empty, successful answer', () => {
  const { none, candidates } = parseObserver('NONE');
  assert.equal(none, true);
  assert.equal(candidates.length, 0);
});

test('evidence refs must look like session:seq or session#tN', () => {
  const { refs, dropped } = parseEvidence('s1:12, not-a-ref, s2:9, s3#t4, s4:t5');
  assert.deepEqual(refs, ['s1:12', 's2:9', 's3#t4', 's4#t5']);
  assert.deepEqual(dropped, ['not-a-ref']);
});

test('reflector parser separates verbs', () => {
  const { ops, rejected } = parseReflector([
    'ADD | lesson | project | 0.8 | new thing here | s1:3',
    'EDIT | cog_abc | better wording here | s1:4',
    'MERGE | cog_a | cog_b | merged text here',
    'RETIRE | cog_c | contradicted by s2:9',
    'DELETE | cog_d | nope',
  ].join('\n'));
  assert.deepEqual(ops.map((o) => o.verb), ['ADD', 'EDIT', 'MERGE', 'RETIRE']);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, 'unknown_verb');
});

test('hypotheses are never auto-promoted even at high confidence', () => {
  const d = initialStatus({ kind: 'hypothesis', confidence: 0.99, evidence: ['s1:1'] });
  assert.equal(d.status, 'candidate');
});

test('env_fact needs a verified check before it becomes active', () => {
  const base = { kind: 'env_fact', confidence: 0.95, evidence: ['s1:1'] };
  assert.equal(initialStatus(base, { verifiedEvidence: 0 }).status, 'candidate');
  assert.equal(initialStatus(base, { verifiedEvidence: 2 }).status, 'active');
});

test('probe extraction prefers a path', () => {
  assert.equal(extractProbe('课件工程在 /root/ws/courseware，不在默认目录'), '/root/ws/courseware');
  assert.equal(extractProbe('reme 服务监听 port 2333'), '2333');
});

test('curate refuses a candidate without evidence', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-cur-'));
  const db = openStore(join(tmp, 'l.db'));
  const res = applyCandidate(db, { kind: 'lesson', scope: 'project', confidence: 0.9, content: 'x'.repeat(40), evidence: [] }, { machine_id: 'm1', project: 'p' });
  assert.equal(res.action, 'rejected');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognition').get().n, 0);
});

test('near-duplicate reinforces instead of piling up', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-cur-'));
  const db = openStore(join(tmp, 'l.db'));
  const ctx = { machine_id: 'm1', project: 'p' };
  const first = applyCandidate(db, { kind: 'lesson', scope: 'project', confidence: 0.8, content: '课件工程必须先确认工作目录再执行脚本', evidence: ['s1:1'] }, ctx);
  assert.equal(first.action, 'inserted');
  const second = applyCandidate(db, { kind: 'lesson', scope: 'project', confidence: 0.8, content: '课件工程必须先确认工作目录再执行脚本', evidence: ['s2:1'] }, ctx);
  assert.equal(second.action, 'reinforced');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognition').get().n, 1);
});

test('cognition ids are stable for identical content', () => {
  const a = cognitionId({ kind: 'lesson', scope: 'project', machine_id: 'm1', project: 'p', content: 'same text' });
  const b = cognitionId({ kind: 'lesson', scope: 'project', machine_id: 'm1', project: 'p', content: 'same  text' });
  assert.equal(a, b, 'whitespace differences must not create duplicates');
});

test('capacity gate retires rather than deletes', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-cur-'));
  const db = openStore(join(tmp, 'l.db'));
  for (let i = 0; i < 5; i += 1) {
    insertCognition(db, {
      id: `c${i}`, kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
      content: `lesson number ${i} with some text`, evidence_refs: '[]',
      status: 'active', confidence: 0.9 - i * 0.1,
    });
  }
  const res = enforceCapacity(db, { maxRecords: 2, maxChars: 100000, retireIdleDays: 0 });
  assert.ok(res.retired >= 3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM cognition WHERE status='active'").get().n <= 2, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognition').get().n, 5, 'rows must never be deleted');
});

test('recall respects the char ceiling and logs a shadow decision', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-rec-'));
  const db = openStore(join(tmp, 'l.db'));
  insertCognition(db, {
    id: 'c1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程在 /root/ws/courseware，不在默认工作目录', evidence_refs: '[]',
    status: 'active', confidence: 0.9,
  });
  const out = recall(db, { query: '课件工程在哪', machine_id: 'm1', project: 'demo', limit: 3, maxChars: 60 });
  assert.equal(out.picked.length, 1);
  assert.ok(out.chars <= 60);
  logShadow(db, { query: '课件工程在哪', picked: out.picked, chars: out.chars });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM recall_shadow').get().n, 1);
});

test('env_fact does not verify against its own episode (no circular proof)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-cur-'));
  const db = openStore(join(tmp, 'l.db'));
  const now = Date.now();
  db.prepare(`INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
      objective, attempts, result, outcome, evidence_refs)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('s1#t1', 's1', 'm1', 'p', now, now + 1000, 'obj',
    JSON.stringify([{ seq: 1, name: 'bash', digest: 'x', args: 'ls /root/ws/courseware', paths: ['/root/ws/courseware'] }]),
    'saw /root/ws/courseware', 'ok', '[]');
  const cand = { kind: 'env_fact', scope: 'project', confidence: 0.9,
    content: '课件工程在 /root/ws/courseware', evidence: ['s1#t1:1'] };
  const res = applyCandidate(db, cand, { machine_id: 'm1', project: 'p', episode_id: 's1#t1' });
  assert.equal(res.status, 'candidate', 'source episode must not self-verify the fact');

  // A genuinely later, successful episode that also shows the path DOES verify it.
  db.prepare(`INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
      objective, attempts, result, outcome, evidence_refs)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('s2#t1', 's2', 'm1', 'p', now + 5000, now + 6000, 'obj2',
    '[]', 'built from /root/ws/courseware successfully', 'ok', '[]');
  // Promotion happens in the periodic re-evaluation pass, not by re-inserting.
  const pass = reevaluateCandidates(db);
  assert.equal(pass.promoted, 1);
  assert.equal(pass.details[0].reason, 'env_fact_verified_later');
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id = ?").get(res.id).status, 'active');
});

test('a procedure needs corroboration before it goes active', () => {
  const one = initialStatus({ kind: 'procedure', confidence: 0.9, evidence: ['s1:1'] }, { distinctSessions: 1 });
  assert.equal(one.status, 'candidate');
  const two = initialStatus({ kind: 'procedure', confidence: 0.9, evidence: ['s1:1', 's2:3'] }, { distinctSessions: 2 });
  assert.equal(two.status, 'active');
});
