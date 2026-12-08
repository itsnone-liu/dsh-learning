#!/usr/bin/env node
/**
 * 迁移到"认知结构层"（2026-12-07 第 0/1 步）。
 *
 * 做三件事：
 *   1) cognition 加 origin 列（来源维度：归纳/类比/外部），旧行默认 induction
 *   2) 建 cognition_rel 表（认知之间的一等关系节点）
 *   3) 回填 origin：把能从证据判定为"跨领域类比"的认知标成 analogy
 *      ——**只标有明确外部借用迹象的**，判不准的留 induction（宁可漏标不可错标）
 *
 * 幂等：可重复运行。
 *
 * 用法：
 *   node scripts/migrate-cognition-structure.mjs           # 迁移
 *   node scripts/migrate-cognition-structure.mjs --dry-run # 只报告
 */
import { existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

import { openStore, entrenchment, refreshWeights } from '../store/db.mjs';
import { config } from '../config.mjs';

const dryRun = process.argv.includes('--dry-run');

// 外部借用的迹象：认知正文里出现"如同/相当于/像…一样/借鉴/取自"这类跨领域措辞。
// ⚠️ 这是**启发式**，只用来标 origin，不改内容也不改状态。判不准的留 induction。
const ANALOGY_HINTS = [
  /\bas (?:in|like) [a-z ]{3,40} (?:theory|model|framework|principle)/i,
  /类似(?:于)?\s*\S{2,20}(?:理论|模型|框架|原理|定律|法则)/,
  /(?:借鉴|取自|源自|仿照|参照)\s*\S{2,20}(?:理论|模型|框架|原理|定律|法则|做法)/,
  /\banalog(?:y|ous) to\b/i,
  /\bby analogy\b/i,
  /相当于\s*\S{2,20}(?:理论|模型|框架)/,
];

function hasAnalogyHint(text) {
  return ANALOGY_HINTS.some((re) => re.test(String(text ?? '')));
}

function main() {
  const dbPath = config.dbPath;
  if (!existsSync(dbPath)) {
    console.error(JSON.stringify({ error: 'db_not_found', path: dbPath }));
    process.exit(1);
  }

  const report = { dbPath, dryRun, origin: {}, relations: {}, analogy_marks: [] };

  // 备份
  if (!dryRun) {
    const backupDir = join(homedir(), '.dsh-learning', 'backups');
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = join(backupDir, `learning.pre-structure.${stamp}.db`);
    copyFileSync(dbPath, dest);
    report.backup = dest;
  }

  const db = openStore(dbPath, { readonly: dryRun });

  // 1) origin 分布（迁移后由 openStore 的 migrate 补列；readonly 时读不到新列）
  const originRows = dryRun
    ? db.prepare("SELECT 'induction' AS origin, COUNT(*) AS n FROM cognition").all()
    : db.prepare('SELECT origin, COUNT(*) AS n FROM cognition GROUP BY origin').all();
  report.origin.before = Object.fromEntries(originRows.map((r) => [r.origin, r.n]));

  // 2) 找出带类比迹象的认知（只标 origin，不动内容与状态）
  const candidates = db.prepare(
    "SELECT id, kind, status, content FROM cognition WHERE status != 'retired'",
  ).all();
  const marked = candidates.filter((r) => hasAnalogyHint(r.content));
  report.analogy_marks = marked.map((r) => ({ id: r.id, kind: r.kind, status: r.status }));

  if (!dryRun && marked.length) {
    const stmt = db.prepare("UPDATE cognition SET origin = 'analogy' WHERE id = ? AND origin = 'induction'");
    for (const r of marked) stmt.run(r.id);
  }
  report.origin.marked_analogy = marked.length;

  // 3) 扎根度回填：先给关系表算权重（认知之间的支撑关系）
  //    注意：**不自动建立关系**——关系必须有依据（supports/tensions 由归纳过程产出），
  //    这里只把"已有关系"的权重刷新。没有依据的关系不能凭空建。
  if (!dryRun) {
    const rel = refreshWeights(db);
    report.relations.recomputed = rel;
  }

  const afterRows = dryRun
    ? report.origin.before
    : Object.fromEntries(db.prepare('SELECT origin, COUNT(*) AS n FROM cognition GROUP BY origin').all()
      .map((r) => [r.origin, r.n]));
  report.origin.after = afterRows;

  console.log(JSON.stringify(report, null, 2));
  db.close();
}

main();
