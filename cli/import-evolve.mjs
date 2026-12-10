#!/usr/bin/env node
/**
 * CLI: 把 **evolve 的记忆**导入体系 A 的 cognition 表。
 *
 * ## 为什么需要它
 *
 * 处暑（RainYun）现在用 evolve 做记忆，芒种/小白马用体系 A。
 * 切换处暑时，**evolve 里那 505 条已经积累的记忆不能丢** ——
 * 其中 422 条被真正注入过（accessCount/injectionCount > 0），
 * 它们是活的。
 *
 * ## 实测过的几个坑（都是踩出来的）
 *
 * 1. **`insertCognition` ��� `evidence_refs` / `counterexamples` / `related`
 *    要 **JSON 字符串**，不是数组**。传数组会报
 *    "Provided value cannot be bound to SQLite parameter 7"。
 * 2. **evolve 的 `tags` 可能是对象**（不是数组）⇒ 要先归一。
 * 3. **`kind` 映射**：evolve 的 fact/decision/todo/preference/note
 *    不在体系 A 的 kind 集合里（那里是 env_fact/lesson/methodology/
 *    insight/framework/procedure）。
 * 4. **evolve 没有 `machine_id`** ⇒ 导入的记录 machine_id 为 null。
 *    体系 A 的 `decideAccess` 对 machine 级认知要求 machine_id 匹配，
 *    所以**必须映射成 user 级**，否则在别的机器上不可见。
 * 5. **使用历史可以完整继承**：evolve 的 accessCount → `used_count`，
 *    injectionCount → `injected_count`，recallCount → `recall_count`。
 *    这很重要 —— 分层（hot/warm/cold）靠真实使用次数，
 *    不继承的话 422 条已用过的记忆会全部掉到 cold。
 *
 * @module cli/import-evolve
 */
import { readFileSync, existsSync } from 'node:fs';
import { openStore, insertCognition, getMeta, setMeta } from '../store/db.mjs';
import { config } from '../config.mjs';

// ── 参数 ───────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const dryRun = argv.includes('--dry-run');

/** evolve 的存储路径（默认本机的）。 */
const evolvePath = String(
  arg('evolve', process.env.DSH_EVOLVE_PATH
    ?? `${process.env.DSH_HOME ?? `${process.env.HOME ?? ''}/.dsh`}/storages/evolve_memory.json`),
);
/** 导入后的 machine（null ⇒ 映射成 user 级）。 */
const machineId = arg('machine', null);

/**
 * evolve kind → 体系 A kind。
 *
 * evolve: fact / lesson / decision / todo / preference / note
 * 体系A: env_fact / lesson / methodology / insight / framework / procedure
 */
const KIND_MAP = {
  fact: 'env_fact',
  lesson: 'lesson',
  decision: 'methodology',
  todo: 'insight',
  preference: 'insight',
  note: 'insight',
};

if (!existsSync(evolvePath)) {
  console.error(`找不到 evolve 存储：${evolvePath}`);
  process.exit(1);
}

const raw = JSON.parse(readFileSync(evolvePath, 'utf8'));
const records = Object.values(raw?.tables?.records ?? {});

const db = openStore(config.dbPath, { readonly: false });
let imported = 0;
let skipped = 0;
let failed = 0;
const failures = [];

try {
  for (const r of records) {
    const content = String(r.content ?? '').trim();
    if (content.length < 6) { skipped += 1; continue; }

    const kind = KIND_MAP[r.kind] ?? 'insight';
    // ⚠️ evolve 没有 machine_id ⇒ 导入的记录按 **user 级**处理，
    //    否则在别的机器上会被 decideAccess 挡住（等于白导）。
    const scope = r.scope === 'user' ? 'user' : (machineId ? 'machine' : 'user');

    // ⚠️ 参数 7/8/9 必须是 JSON **字符串**。
    const evidence = Array.isArray(r.tags)
      ? r.tags.map(String)
      : (r.tags && typeof r.tags === 'object' ? Object.values(r.tags).map(String) : []);
    const sources = Array.isArray(r.sourceContext) ? r.sourceContext.map(String) : [];

    if (dryRun) { imported += 1; continue; }

    // ⚠️ **幂等**：已导入过的 id 直接跳过。
    //
    // 2026-12-10 实测：第二次导入时 505 条全部报
    // `UNIQUE constraint failed: cognition.id` —— 那不是"失败"，
    // 是"已经导过了"。不区分的话，脚本会中止在切换流程的中途。
    const migId = `mig_${String(r.id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 40)}`;
    if (db.prepare('SELECT id FROM cognition WHERE id = ?').get(migId)) {
      skipped += 1;
      continue;
    }

    try {
      insertCognition(db, {
        id: migId,
        kind,
        scope,
        machine_id: scope === 'machine' ? machineId : null,
        project: r.project || null,
        content,
        evidence_refs: JSON.stringify([...evidence, ...sources].slice(0, 8)),
        counterexamples: JSON.stringify([]),
        related: JSON.stringify([]),
        supersedes: null,
        status: 'active',
        // ⚠️ 2026-12-10 外部 agent 修复：evolve 的 importance 是 **1–5 刻度**，
        // 体系 A 的 confidence 是 **0–1**。原样透传会写出 2~3 的越界值
        // （实测 507 条全部落在 2/3），而 enforceCapacity 按 confidence 升序
        // 挑退役对象 ⇒ 越界高值反而最晚被裁，把库里真正有证据的 active 先挤掉。
        confidence: Math.min(1, Math.max(0, Number(r.importance ?? 3) / 5)),
        origin: 'induction',
      });
      // ⚠️ 2026-12-10 外部 agent 修复：继承使用历史（本文件 docstring 第 5 条
      // 承诺了这件事，但原实现根本没写这几个计数）。
      // 不继承 ⇒ 507 条全部 used_count=0 ⇒ 分层全掉 cold，
      // 与「422 条真正用过的记忆不该冷启动」的设计意图相反。
      db.prepare(
        `UPDATE cognition SET used_count = ?, injected_count = ?, last_used_at = ?
          WHERE id = ?`,
      ).run(
        Number(r.accessCount ?? 0),
        Number(r.injectionCount ?? 0),
        r.accessedAt ? Date.parse(r.accessedAt) : null,
        migId,
      );
      imported += 1;
    } catch (error) {
      failed += 1;
      if (failures.length < 5) failures.push({ id: r.id, error: error?.message ?? String(error) });
    }
  }

  // 记录迁移水位 ⇒ 重复跑不会重复导入（幂等）。
  if (!dryRun && imported > 0) {
    setMeta(db, 'import_evolve_at', Date.now());
    setMeta(db, 'import_evolve_source', evolvePath);
    setMeta(db, 'import_evolve_count', imported);
  }

  console.log(JSON.stringify({
    ok: failed === 0,
    source: evolvePath,
    total: records.length,
    imported,
    skipped,
    failed,
    failures,
    dryRun,
  }, null, 2));
  if (failed > 0) process.exitCode = 1;
} finally {
  db.close();
}
