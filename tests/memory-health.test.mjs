import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryHealth } from '../lib/memory-health.mjs';

function fixture(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'dl-health-'));
  const storePath = join(dir, 'store.json');
  writeFileSync(storePath, JSON.stringify({ tables: { records: rows } }));
  return storePath;
}

test('reports congestion when the pending queue nears its cap', () => {
  const rows = {};
  for (let i = 0; i < 41; i += 1) rows[`p${i}`] = { id: `p${i}`, content: 'x'.repeat(50), tags: ['pending'] };
  const snap = memoryHealth({ storePath: fixture(rows), budget: 100000 });
  assert.equal(snap.pending, 41);
  assert.equal(snap.status, 'congested');
});

test('reports both when pending is full and chars exceed the budget', () => {
  const rows = {};
  for (let i = 0; i < 50; i += 1) rows[`p${i}`] = { id: `p${i}`, content: 'x'.repeat(10), tags: ['pending'] };
  rows.c1 = { id: 'c1', content: 'y'.repeat(2000), tags: [] };
  const snap = memoryHealth({ storePath: fixture(rows), budget: 1000 });
  assert.equal(snap.status, 'both');
  assert.equal(snap.overBy, 1000);
  assert.match(snap.hint, /saved:false/);
});

test('forgotten rows are excluded from both pools', () => {
  const rows = {
    a: { id: 'a', content: 'z'.repeat(500), tags: [], forgottenAt: '2026-01-01' },
    b: { id: 'b', content: 'ok', tags: [] },
  };
  const snap = memoryHealth({ storePath: fixture(rows), budget: 100 });
  assert.equal(snap.confirmed, 1);
  assert.equal(snap.confirmedChars, 2);
  assert.equal(snap.status, 'ok');
});

test('a missing store degrades to unavailable, never throws', () => {
  const snap = memoryHealth({ storePath: '/nonexistent/nope.json' });
  assert.equal(snap.status, 'unavailable');
});
