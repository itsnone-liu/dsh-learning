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
/**
 * Recursively discover session logs under a root.
 *
 * 2026-12-07 修 P0-3：旧实现只扫 **2 层**（root/project/sessionId/file），
 * 但 `sessions-archive/` 实际是 3-4 层：
 *   sessions-archive/auto-20261206_041701/<project>/<sessionId>/session.v4.jsonl.zstd
 * 实测：磁盘上 1,013 个会话文件，旧实现只看到 33 个 ——
 * **963 个归档会话从未被采集过**。这是比崩溃更大的黑洞：
 * 崩溃是"整夜零产出"，漏扫是"永远采不到 95% 的输入"。
 *
 * 现在递归下降到最多 `maxDepth` 层，见到 `*.jsonl.zstd` 即收。
 *
 * **sessionId 不取目录名**：目录名不总是 session id——
 * `subagent_fork` 生成的子会话目录名是裸 UUID（实测 9 个），
 * 子代理会话在 /root/.dsh/sessions 下与普通会话混放。
 * 真实 session id 在会话**内部**（`session` 事件的 id），由 collectFile
 * 读 header 时取得；这里只记目录名作为 `dirHint` 兜底。
 */
export function listSessionLogs(root, { limit = Infinity, maxDepth = 6 } = {}) {
  if (!existsSync(root)) return [];
  const out = [];

  const walk = (dir, depth, projectDirName) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path, depth + 1, depth === 0 ? entry.name : projectDirName);
        continue;
      }
      if (!entry.name.endsWith('.jsonl.zstd')) continue;
      try {
        const st = statSync(path);
        out.push({
          path,
          // 目录名只是提示；真实 session id 由 collectFile 从 header 读出。
          dirHint: basename(dir),
          projectSlug: projectDirName ?? basename(root),
          mtime: st.mtimeMs,
          size: st.size,
        });
      } catch {
        /* archived mid-scan */
      }
    }
  };

  walk(root, 0, null);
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

  // 真实 session id 来自会话头（`session` 事件的 id 字段），不是目录名——
  // 子代理会话的目录名是裸 UUID（实测 9 个），用目录名会造出假 session id。
  const sessionId = header.id ?? file.dirHint ?? 'unknown-session';

  const cwd = header.cwd ?? '';
  // Windows sessions carry Windows paths ("D:\\AI-Teaching-Assistant"), where POSIX
  // basename() returns the whole string. Split on both separators so a project keeps
  // one name no matter which machine learned it.
  const project = cwd ? (String(cwd).split(/[\\/]/).filter(Boolean).pop() ?? 'unknown') : 'unknown';
  // 2026-12-07 修 P0-2：normalizeSession **漏了 try/catch**——
  // 同一个函数里 decodeSessionLog（第 90-92 行）有，normalizeSession 没有。
  // 结果：一个坏文件让整夜收集抛异常终止，**阻断它后面所有文件**
  // （collect.mjs 按 mtime 倒序，毒文件排前面 → 后面全部采不到）。
  // 现在：坏文件只跳过自己，继续下一个。
  let episodes;
  try {
    episodes = normalizeSession(
      events,
      { sessionId, machineId: machine, project, rawBytes: file.size },
      limits,
    );
  } catch (error) {
    const message = `normalize:${error.message.slice(0, 120)}`;
    recordStage(db, { stage: 'collected', signal: 'normalize_failed', value: 1 });
    return { episodes: 0, inserted: 0, updated: 0, skipped: message };
  }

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
    sinceTime = null,
  } = opts;

  const files = [];
  for (const root of roots) files.push(...listSessionLogs(root));

  // 2026-12-07 修 P1-3：checkpoint 之前被 import 却从未被调用，
  // 所以每晚都从 0 全量重扫 1,013 个文件（315MB），幂等性 100% 靠
  // episode_id 去重硬扛。而 maxSessions=40 的预算根本追不上——
  // 按 mtime 倒序，每晚永远只处理最新的 40 个，旧的一直采不到。
  //
  // 现在：用 checkpoint 作为时间下界。**按项目分别判断**——不能用
  // 全局 MAX(last_time)：那样一个"新项目"的 checkpoint 会把其他项目的
  // 文件全部跳过（永远补不回来）。也不该用 MIN（那等于没过滤）。
  //
  // 每个文件的判定：**它自己那个项目**的 checkpoint。
  //   mtime > 该项目 checkpoint → 未采过，优先
  //   否则 → 已采过（可能是上次没跑完），排后面等预算
  const checkpoints = new Map(
    db.prepare('SELECT project, last_time FROM checkpoint WHERE machine_id = ?')
      .all(machine)
      .map((r) => [r.project, Number(r.last_time) || 0]),
  );
  const floorFor = (slug) => checkpoints.get(slug) ?? 0;

  const fresh = [];
  const stale = [];
  for (const f of files) {
    if (sinceTime !== null && f.mtime < sinceTime) {
      stale.push(f);
      continue;
    }
    if (f.mtime > floorFor(f.projectSlug)) fresh.push(f);
    else stale.push(f);
  }
  // 新文件优先；同组内按 mtime 倒序（新的先采）
  fresh.sort((a, b) => b.mtime - a.mtime);
  stale.sort((a, b) => b.mtime - a.mtime);
  const candidates = [...fresh, ...stale];

  const stats = {
    files: 0, episodes: 0, inserted: 0, updated: 0, bytes: 0,
    skipped: [], fresh: fresh.length, stale: stale.length,
  };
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
    setCheckpoint(db, machine, file.projectSlug, {
      last_time: file.mtime, last_session: file.dirHint,
    });
  }
  return stats;
}