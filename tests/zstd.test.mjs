import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeSessionLog, parseEvents } from '../lib/zstd.mjs';

const REAL = '/root/.dsh/sessions/--root-project-workspace-stock-selector-v2--/session-d65abcb7-4683-425d-964d-eabada4164f8/session.v4.jsonl.zstd';

test('decodes every zstd frame, not just the first', () => {
  if (!existsSync(REAL)) return; // environment without production logs
  const { text, via } = decodeSessionLog(REAL);
  assert.ok(text.length > 10_000, `decoded only ${text.length} chars — multi-frame regression`);
  const { events } = parseEvents(text);
  assert.ok(events.length > 20, `only ${events.length} events`);
  assert.equal(events[0].type, 'session');
  assert.ok(['cli', 'framesplit'].includes(via));
});

test('a single-frame file still decodes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dl-zstd-'));
  const p = join(dir, 'x.jsonl.zstd');
  // Build a real zstd frame through the CLI so the test does not need a library.
  const plain = Buffer.from('{"type":"session"}\n{"type":"turn/start","data":{"turn":1}}\n');
  writeFileSync(p, execFileSync('zstd', ['-q', '-c'], { input: plain }));
  const { text } = decodeSessionLog(p);
  const { events } = parseEvents(text);
  assert.equal(events.length, 2);
});

test('truncated/corrupt input fails loudly instead of silently returning nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dl-zstd-'));
  const p = join(dir, 'bad.jsonl.zstd');
  writeFileSync(p, Buffer.from('not a zstd file at all'));
  assert.throws(() => decodeSessionLog(p), /decode|truncated|frame/i);
});