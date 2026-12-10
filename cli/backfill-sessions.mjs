#!/usr/bin/env node
/**
 * CLI: 一次性把**全部**历史会话采完（方案：首次接入时的回填）。
 *
 * ## 为什么需要它
 *
 * 日常采集有配额（`maxSessionsPerRun` 默认 40、字节上限 40MB）——
 * 那是为"每晚增量"设计的。但**首次接入**某台机器时，磁盘上躺着几百个
 * 历史会话（芒种：468 活动 + 167 归档 = 179MB），按配额磨要十几晚。
 *
 * 而那些历史会话恰恰是**最值钱的部分** —— 体系 A 的全部认知都从它们来。
 *
 * ## 用法
 *
 *   node cli/backfill-sessions.mjs            # 采完（配额自动放大）
 *   node cli/backfill-sessions.mjs --dry-run  # 只看会采多少
 *   node cli/backfill-sessions.mjs --archives # 连归档一起采（默认只采活动会话）
 *
 * ⚠️ 这是**一次性**操作，不是日常路径。跑完之后日常采集照旧走配额。
 */

import { config } from '../config.mjs';
import { openStore, ensureEpisodeIndex } from '../store/db.mjs';
import { runCollect } from '../collector/collect.mjs';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const archives = argv.includes('--archives');

/**
 * 一次采完需要的配额。
 *
 * 上限给得比"实际需要"大一点（留余量给新文件），但**不是无限** ——
 * 无限会让一个巨大的归档把内存和时长吃光。
 */
const SESSION_CAP = 5000;
const BYTE_CAP = 2 * 1024 * 1024 * 1024;   // 2GB

const db = openStore(config.dbPath, { readonly: false });
try {
  ensureEpisodeIndex(db);

  const roots = [config.sessionsRoot];
  if (archives) roots.push(config.archiveRoot);

  const stats = runCollect(db, {
    roots,
    machine: config.machine,
    maxSessions: SESSION_CAP,
    maxBytes: BYTE_CAP,
  });

  const summary = {
    files: stats.files?.length ?? 0,
    episodes: stats.episodes ?? 0,
    inserted: stats.inserted ?? 0,
    updated: stats.updated ?? 0,
    skipped: (stats.skipped ?? []).length,
    dryRun,
    archives,
  };
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(`回填失败：${error?.message ?? error}`);
  process.exitCode = 1;
} finally {
  db.close();
}
