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
import {
  upsertEpisode, getCheckpoint, setCheckpoint, recordStage,
  markFileCollected, collectedPaths, collectedFileMeta,
  markFileFailed, failedPaths,
} from '../store/db.mjs';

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
    // 单个文件最多尝试几次（失败后不再试）。毒文件不该每晚都试一遍。
    maxFileAttempts = 3,
  } = opts;

  const files = [];
  for (const root of roots) files.push(...listSessionLogs(root));

  // 2026-12-07 修 P1-3（第二版）：**显式登记已采集的文件路径**。
  //
  // 第一版用 checkpoint（last_time 水位线）当判据，实测不行：
  // 水位线只对"单调递增的新文件流"有效。回填要按 mtime **升序**处理旧文件
  // （降序会卡在最新文件上），但升序处理旧文件**不会让 MAX(last_time) 前进**
  // → 那些文件永远算 stale → 每轮重跑同一批（实测：轮 0 inserted 523，
  // 轮 1-7 全是 0）。
  //
  // 现在：已采集的**路径**才是判据。checkpoint 保留为辅助信息
  // （记录"读到哪了"，便于人工排查）。
  //
  // 2026-12-07 修审阅 #1：路径登记不能一刀切"跳过"。要分三类：
  //   ① 已完成且不可变 → 跳过（回填的归档会话属于这类）
  //   ② 仍在增长       → **要再采**（活动会话！第一次采集后新追加的经历
  //                      不能再丢——实测当前活跃会话首次采集后又长了 937KB）
  //   ③ 采集失败       → 不登记，允许重试（失败的永久标记"已采集"= 永久丢数据）
  //
  // 判据：登记时记了 size；现在 size 变了 → 文件增长了 → 重采。
  //      增量由 episode_id 去重天然处理（upsertEpisode 判重）。
  const collected = collectedFileMeta(db, machine);
  const already = collectedPaths(db, machine);
  // ③ 失败太多次的文件不再重试（毒文件不该每晚都试一遍）。
  const dead = failedPaths(db, machine, { maxAttempts: maxFileAttempts });

  const fresh = [];
  const stale = [];
  const regrown = [];
  for (const f of files) {
    if (dead.has(f.path)) continue;                   // ③ 失败次数超限 → 跳过
    const meta = collected.get(f.path);
    if (meta) {
      // 已登记。文件是否还在增长？
      if (Number(meta.size ?? 0) > 0 && f.size > Number(meta.size)) {
        regrown.push(f);                            // ② 仍在增长 → 重采
        continue;
      }
      continue;                                     // ① 未变化 → 跳过
    }
    if (sinceTime !== null && f.mtime < sinceTime) {
      stale.push(f);                             // 显式要求只处理某个时间之后
      continue;
    }
    if (dead.has(f.path)) continue;               // ③ 失败次数超限 → 跳过
    fresh.push(f);
  }
  // 新文件优先（mtime 降序：越新越先）；
  // 旧文件（回填）按 mtime **升序**——从最老的开始补，checkpoint 才能单调前进。
  fresh.sort((a, b) => b.mtime - a.mtime);
  stale.sort((a, b) => a.mtime - b.mtime);
  const candidates = [...regrown, ...fresh, ...stale];

  const stats = {
    files: 0, episodes: 0, inserted: 0, updated: 0, bytes: 0,
    skipped: [], fresh: fresh.length, stale: stale.length,
    regrown: regrown.length,
    alreadyCollected: already.size,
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
    if (res.skipped) {
      stats.skipped.push({ path: file.path, reason: res.skipped });
      // 2026-12-07 修审阅 #1：**失败不登记**。
      // 旧实现失败后仍 markFileCollected → 解析失败的文件被永久标记"已采集"
      // → 那个会话的经历永远拿不到。现在失败单独记（带次数），
      // 超过上限就不再试——毒文件不该每晚都试一遍。
      markFileFailed(db, file.path, {
        machine_id: machine, project: file.projectSlug, reason: res.skipped,
        mtime: file.mtime, size: file.size,
      });
      continue;
    }
    // Per-project checkpoint: remember how far we've read.
    setCheckpoint(db, machine, file.projectSlug, {
      last_time: file.mtime, last_session: file.dirHint,
    });
    // 显式登记已采集路径——幂等去重的真实判据（checkpoint 只是辅助信息）。
    // 注意记的是**当前** size：下次文件变大就能识别出"还在增长"。
    markFileCollected(db, file.path, {
      machine_id: machine, project: file.projectSlug,
      mtime: file.mtime, size: file.size, episodes: res.episodes,
    });
  }
  return stats;
}