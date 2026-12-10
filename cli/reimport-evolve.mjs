#!/usr/bin/env node
/**
 * CLI: 修正**已导入**的 evolve 记忆（scope / kind / confidence / 计数）。
 *
 * ## 为什么需要它
 *
 * 2026-12-10 上午切换处暑时导入的 507 条，用的是**修复前**的映射：
 *   - scope：一律 user 级 ⇒ **193 条 project 级决策被提升为全局可见**
 *   - kind：decision → methodology（决策冒充方法论）
 *   - confidence：一律按 importance 缩放（"重要"被当成"可信"）
 *   - 计数：accessCount → used_count（被访问 ≠ 被运用）
 *
 * `cli/import-evolve.mjs` 之后修了这些，但**存量行不会自动更新**
 * （导入是幂等的：已存在就跳过）。
 *
 * ⇒ 这个脚本**就地修正**已存在的 `mig_*` 行，不新增、不删除。
 *
 * ## 用法
 *
 *   node cli/reimport-evolve.mjs --evolve <path>            # 修正
 *   node cli/reimport-evolve.mjs --evolve <path> --dry-run  # 只看会改什么
 *
 * ⚠️ 只改 `mig_*` 前缀的行 —— 体系 A 自己的认知**不受影响**。
 */
import { readFileSync, existsSync } from 'node:fs';
import { openStore } from '../store/db.mjs';
import { config } from '../config.mjs';
import { machineId as localMachineId } from '../collector/collect.mjs';

const argv = process.argv.slice(2);
const arg = (n, d = null) => {
  const i = argv.indexOf(`--${n}`);
  if (i === -1) return d;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const dryRun = argv.includes('--dry-run');

const evolvePath = String(
  arg('evolve', process.env.DSH_EVOLVE_PATH
    ?? `${process.env.DSH_HOME ?? `${process.env.HOME ?? ''}/.dsh`}/storages/evolve_memory.json`),
);

const KIND_MAP = {
  fact: 'env_fact', lesson: 'lesson', decision: 'insight',
  todo: 'insight', preference: 'insight', note: 'insight',
};
const KIND_CONFIDENCE = {
  fact: 0.5, lesson: 0.5, decision: 0.4,
  todo: 0.3, preference: 0.4, note: 0.3,
};

if (!existsSync(evolvePath)) {
  console.error(`找不到 evolve 存储：${evolvePath}`);
  process.exit(1);
}

const machineId = localMachineId();
const recs = Object.values(
  JSON.parse(readFileSync(evolvePath, 'utf8'))?.tables?.records ?? {},
);

const db = openStore(config.dbPath, { readonly: false });
let fixedScope = 0, fixedKind = 0, fixedConf = 0, fixedCounters = 0, skipped = 0;

try {
  for (const r of recs) {
    const migId = `mig_${String(r.id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 40)}`;
    const row = db.prepare(
      'SELECT id, scope, project, kind, confidence, evidence_refs, used_count, injected_count FROM cognition WHERE id = ?',
    ).get(migId);
    if (!row) { skipped += 1; continue; }

    const origKind = String(r.kind ?? '').trim();
    const origProject = String(r.project ?? '').trim();
    const wantScope = r.scope === 'user' ? 'user' : (origProject ? 'project' : 'user');
    const wantKind = KIND_MAP[r.kind] ?? 'insight';
    const wantConf = Math.min(1, Math.max(0,
      (KIND_CONFIDENCE[origKind] ?? 0.4) + (Number(r.importance ?? 3) - 3) * 0.05));
    // 计数语义修正：used_count ← injectionCount，injected_count ← accessCount
    const wantUsed = Number(r.injectionCount ?? 0);
    const lastUsedAt = r.accessedAt ? Date.parse(r.accessedAt) || null : null;
    const wantInj = Number(r.accessCount ?? 0);

    const scopeChanged = row.scope !== wantScope;
    const kindChanged = row.kind !== wantKind;
    const confChanged = Math.abs(Number(row.confidence ?? 0) - wantConf) > 0.001;
    const countersChanged = Number(row.used_count ?? 0) !== wantUsed
      || Number(row.injected_count ?? 0) !== wantInj;

    // 原类型标记
    let refs = [];
    try { refs = JSON.parse(row.evidence_refs || '[]'); } catch { refs = []; }
    const marker = origKind ? `evolve:${origKind}` : null;
    const hasMarker = marker && refs.includes(marker);

    if (!scopeChanged && !kindChanged && !confChanged && !countersChanged && hasMarker) continue;

    if (dryRun) {
      if (scopeChanged) fixedScope += 1;
      if (kindChanged) fixedKind += 1;
      if (confChanged) fixedConf += 1;
      if (countersChanged) fixedCounters += 1;
      continue;
    }

    // ⚠️ 标记必须**保留** —— 原来放在末尾再 slice(0,8)，
    // 结果 refs 满 8 条时（全是原 tags）标记被挤掉 ⇒ 37 条丢了原类型。
    const newRefs = marker
      ? JSON.stringify([
        marker,
        ...refs.filter((x) => !String(x).startsWith('evolve:')),
      ].slice(0, 8))
      : row.evidence_refs;

    db.prepare(
      `UPDATE cognition SET scope=?, project=?, kind=?, confidence=?,
              used_count=?, injected_count=?, evidence_refs=?,
              last_used_at=?, updated_at=?
        WHERE id=?`,
    ).run(
      wantScope,
      wantScope === 'project' ? origProject : null,
      wantKind,
      wantConf,
      wantUsed,
      wantInj,
      newRefs,
      // ⚠️ **last_used_at 要写 evolve 的真实 accessedAt**。
      //   不写的话它落到 updated_at（= 现在）⇒ 所有迁移记忆看起来"刚用过"
      //   ⇒ 冷却判定永远不触发 ⇒ "低频冷却"这个状态形同虚设。
      //   （2026-12-10 实测：修了这里，idle 才从 0 天变成真实值。）
      lastUsedAt,
      Date.now(),
      migId,
    );

    if (scopeChanged) fixedScope += 1;
    if (kindChanged) fixedKind += 1;
    if (confChanged) fixedConf += 1;
    if (countersChanged) fixedCounters += 1;
  }

  console.log(JSON.stringify({
    ok: true, source: evolvePath, machine: machineId,
    total: recs.length, skipped,
    fixedScope, fixedKind, fixedConfidence: fixedConf, fixedCounters,
    dryRun,
  }, null, 2));
} finally {
  db.close();
}
