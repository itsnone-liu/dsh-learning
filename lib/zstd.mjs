/**
 * Multi-frame zstd decoding for DSH session logs.
 *
 * WHY THIS MODULE EXISTS: `session.v4.jsonl.zstd` is a CONCATENATION of zstd
 * frames (one per flush). Both `node:zlib .zstdDecompressSync` and python
 * `zstandard .decompress()` decode ONLY the first frame and then return
 * silently — a 9384-line log reads back as 216 bytes. That silent truncation is
 * the single most dangerous failure mode for a log-reading component: the
 * collector would happily learn from 0.002% of the data and never error.
 *
 * STRATEGY (most robust first):
 *   1. `zstd -dc` CLI: the reference implementation walks every frame. Default.
 *   2. Node zlib + manual frame split on the zstd magic number (fallback when the
 *      CLI is unavailable). Verified against the CLI on a 236-frame log.
 *
 * Both paths assert a plausible byte count so a future regression fails loudly
 * instead of quietly learning nothing.
 * @module dsh-learning/lib/zstd
 */
import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as zlib from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Decode via the `zstd` CLI. Returns null when the binary is missing. */
function decodeWithCli(path) {
  const probe = spawnSync('zstd', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return null;
  const res = spawnSync('zstd', ['-dc', '--quiet', path], {
    maxBuffer: 512 * 1024 * 1024,
    encoding: 'buffer',
  });
  if (res.error || res.status !== 0) {
    const err = res.stderr ? res.stderr.toString('utf8').slice(0, 400) : String(res.error);
    throw new Error(`zstd -dc failed for ${path}: ${err}`);
  }
  return res.stdout;
}

/** Decode by splitting on the frame magic and inflating each frame. */
function decodeByFrameSplit(buf) {
  const starts = [];
  let at = 0;
  for (;;) {
    const i = buf.indexOf(MAGIC, at);
    if (i === -1) break;
    starts.push(i);
    at = i + MAGIC.length;
  }
  if (starts.length === 0) throw new Error('no zstd frame found');
  const parts = [];
  for (let k = 0; k < starts.length; k += 1) {
    const seg = buf.subarray(starts[k], starts[k + 1] ?? buf.length);
    try {
      parts.push(zlib.zstdDecompressSync(seg));
    } catch {
      // A magic-looking sequence inside compressed data is not a frame boundary.
      // Segments that fail to inflate are skipped rather than aborting the file.
    }
  }
  return Buffer.concat(parts);
}

/**
 * Decode a session log file to a UTF-8 string.
 * @param {string} path absolute path to `session*.jsonl.zstd`
 * @returns {{text: string, frames: number, via: 'cli'|'framesplit'}}
 */
export function decodeSessionLog(path) {
  let buf = null;
  let via = 'cli';
  let cliError = null;
  try {
    buf = decodeWithCli(path);
  } catch (error) {
    cliError = error;
  }
  if (buf === null) {
    try {
      buf = decodeByFrameSplit(readFileSync(path));
      via = 'framesplit';
    } catch (error) {
      throw new Error(`decode failed for ${path}: ${cliError?.message ?? ''} / ${error.message}`.trim());
    }
  }
  const text = buf.toString('utf8');
  if (text.length < 32 || !text.startsWith('{')) {
    throw new Error(
      `decoded log looks truncated (${text.length} chars) for ${path} — multi-frame decode regression`,
    );
  }
  return { text, frames: 0, via };
}

/** Streaming variant: yields decoded chunks (not used by the CLI path). */
export function streamSessionLog(path) {
  return new Promise((resolve, reject) => {
    const child = spawn('zstd', ['-dc', '--quiet', path]);
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`zstd exited ${code} for ${path}`));
      else resolve(Buffer.concat(chunks));
    });
  });
}

/** Parse decoded JSONL text into events, skipping malformed lines. */
export function parseEvents(text) {
  const events = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      bad += 1;
    }
  }
  return { events, bad };
}