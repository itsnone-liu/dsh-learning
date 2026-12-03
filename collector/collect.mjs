/**
 * Collector: walk DSH session logs incrementally and land episodes.
 *
 * Idempotency contract (tested in tests/collect.test.mjs):
 *   - a checkpoint per (machine, project) remembers the newest session mtime;
 *   - re-running over the same logs inserts ZERO rows (upsert reports 'unchanged');
 *   - a session that was appended to after a run updates only that session.
 *
 * Budget contract: the run stops at maxSessionsPerRun / maxRawBytesPerRun and the
 * checkpoint reflects exactly what was consumed, so the next run resumes.
 *
 * This module never writes to the session logs, and it tolerates the logs being
 * archived mid-flight (ENOENT is a skip, not a crash).
 * @module dsh-learning/collector/collect
 */
import { readdirSync, statSync, existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { decodeSessionLog, parseEvents } from '../lib/zstd.mjs';
import { normalizeSession } from './normalize.mjs';
import { upsertEpisode, getCheckpoint, setCheckpoint, recordStage } from '../store/db.mjs';

/** Stable machine identity: hostname + /etc/machine-id prefix (survives renames). */
export function machineId() {
  let id = '';
  try {
    id = readFileSync('/etc/machine-id', 'utf8').trim().slice(0, 12);
  } catch {
    id = '';
  }
  const host = hostname();
  return id ? `${host}@${id}` : host;
}

/** Find session log files under a root, newest first. */
export function listSessionLogs(root, { limit = Infinity } = {}) {
  if (!existsSync(root)) return [];
  const out = [];
  for (const projectDir of readdirSync(root)) {
    const projectPath = join(root, projectDir);
    let entries;
    try {
      if (!statSync(projectPath).isDirectory()) continue;
      entries = readdirSync(projectPath);
    } catch {
      continue;
    }
    for (const sessionDir of entries) {
      const dir = join(projectPath, sessionDir);
      let files;
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.jsonl.zstd'));
      } catch {
        continue;
      }
      for (const file of files) {
        const path = join(dir, file);
        try {
          const st = statSync(path);
          out.push({
            path,
            sessionId: sessionDir,
            projectSlug: projectDir,
            mtime: st.mtimeMs,
            size: st.size,
          });
        } catch {
          /* archived mid-scan */
        }
      }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, limit);
}

function sessionHeader(events) {
  return events.find((e) => e?.type === 'session') ?? null;
}

/**
 * Collect from one log file into the store.
 * @returns {{episodes:number, inserted:number, updated:number, skipped:string|null}}
 */
export function collectFile(db, file, { limits, machine }) {
  let decoded;
  try {
    decoded = decodeSessionLog(file.path);
  } catch (error) {
    return { episodes: 0, inserted: 0, updated: 0, skipped: `decode:${error.message.slice(0, 120)}` };
  }
  const { events, bad } = parseEvents(decoded.text);
  if (bad > 0) {
    // A malformed line means we may be reading a half-flushed tail; still safe to
    // use what parses, but record it so a systematic corruption is visible.
    recordStage(db, { stage: 'collected', signal: 'malformed_lines', value: bad });
  }
  const header = sessionHeader(events);
  if (!header) return { episodes: 0, inserted: 0, updated: 0, skipped: 'no_session_header' };

  const cwd = header.cwd ?? '';
  // Windows sessions carry Windows paths ("D:\\AI-Teaching-Assistant"), where POSIX
  // basename() returns the whole string. Split on both separators so a project keeps
  // one name no matter which machine learned it.
  const project = cwd ? (String(cwd).split(/[\\/]/).filter(Boolean).pop() ?? 'unknown') : 'unknown';
  const episodes = normalizeSession(
    events,
    { sessionId: file.sessionId, machineId: machine, project, rawBytes: file.size },
    limits,
  );

  let inserted = 0;
  let updated = 0;
  for (const ep of episodes) {
    const verdict = upsertEpisode(db, ep);
    if (verdict === 'inserted') inserted += 1;
    else if (verdict === 'updated') updated += 1;
  }
  if (inserted > 0) {
    recordStage(db, { stage: 'collected', signal: 'episodes', value: inserted });
  }
  return { episodes: episodes.length, inserted, updated, skipped: null };
}

/**
 * Run one collection pass.
 * @param {object} db
 * @param {object} opts { roots, limits, maxSessions, maxBytes, machine }
 */
export function runCollect(db, opts) {
  const {
    roots,
    limits,
    maxSessions = 40,
    maxBytes = 40 * 1024 * 1024,
    machine = machineId(),
    sinceTime = 0,
  } = opts;

  const files = [];
  for (const root of roots) files.push(...listSessionLogs(root));
  // Newest first, skip anything older than the newest checkpoint floor.
  const candidates = files.filter((f) => f.mtime >= sinceTime).slice(0, maxSessions * 3);

  const stats = { files: 0, episodes: 0, inserted: 0, updated: 0, bytes: 0, skipped: [] };
  for (const file of candidates) {
    if (stats.files >= maxSessions) break;
    if (stats.bytes + file.size > maxBytes) break;
    const res = collectFile(db, file, { limits, machine });
    stats.files += 1;
    stats.bytes += file.size;
    stats.episodes += res.episodes;
    stats.inserted += res.inserted;
    stats.updated += res.updated;
    if (res.skipped) stats.skipped.push({ path: file.path, reason: res.skipped });
    // Per-project checkpoint: remember how far we've read.
    const project = file.projectSlug.replace(/^--|--$/g, '').split('-').slice(-1)[0] || 'unknown';
    setCheckpoint(db, machine, project, { last_time: file.mtime, last_session: file.sessionId });
  }
  return stats;
}