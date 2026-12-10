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
import { machineId as localMachineId } from '../collector/collect.mjs';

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
// ⚠️ 默认用**本机** machineId（不是 null）。
//
// 2026-12-10（用户评审第 5 条 + 自查发现）：project 级记忆的 machine_id
// 为 null ⇒ `scopeVisible` 的 project 分支（要求 machine_id 相等）会把它
// **全部隐藏** ⇒ 导入了却永远召不到。
//
// evolve 的记录本身不带机器标识（它单机跑），所以这些记忆**属于本机**。
const machineId = arg('machine', null) || localMachineId();

/**
 * evolve kind → 体系 A kind。
 *
 * evolve: fact / lesson / decision / todo / preference / note
 * 体系A: env_fact / lesson / methodology / insight / framework / procedure
 *
 * ⚠️ 2026-12-10（用户评审第 5 条）：**保留原始类型**。
 *
 * 原来的映射有明显的类型失真：
 *   decision → methodology  —— 一项项目决策**不必然**是一条方法论
 *   todo     → insight      —— 一个**尚未完成**的待办，不该被当成已形成的认知
 *   preference→ insight     —— 偏好不是认识
 *
 * 用户的建议是：**不重新人工整理 507 条**，而是保留迁移前的原始类型与作用域，
 * 明确标记为"历史继承认知"，之后靠正常学习/召回/反思慢慢优化。
 *
 * ⇒ 做法：**原始 kind 记进 `origin` 的前缀**（'evolve:decision'），
 *   而体系 A 的 kind 选一个**语义最接近**的容器：
 *   - decision  → insight（一条判断，不是一套方法）
 *   - todo     → insight（**但标记为待办**，见下）
 *   - preference→ insight
 *   - note     → insight
 *
 * `todo` 尤其要区分：**未完成的待办不该参与闸门**（它不是"已形成的认识"）。
 * 体系 A 的 cognition 表没有"待办"这一档 ⇒ 把它归为 insight，
 * 但 confidence 给 0.3（低）⇒ 容量压力下先被淘汰，也不会被当成可靠认识。
 */
const KIND_MAP = {
  fact: 'env_fact',
  lesson: 'lesson',
  decision: 'insight',
  todo: 'insight',
  preference: 'insight',
  note: 'insight',
};

/**
 * 原始 evolve kind 的置信度基线。
 *
 * ⚠️ `importance`（1–5）是**重要程度**，不是**可信程度**（用户评审第 5 条）。
 * 直接缩放会把"重要但未经验证"的待办映射成高 confidence ⇒
 * 既不容易被淘汰，又会被当成可靠认识。
 *
 * ⇒ 按**类型**给基线（迁移时**不声称**它可信，只说"它是这类的"），
 * 原来的 importance 只作为微调（±0.1）。
 */
const KIND_CONFIDENCE = {
  fact: 0.5,
  lesson: 0.5,
  decision: 0.4,
  todo: 0.3,
  preference: 0.4,
  note: 0.3,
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
    // ⚠️ 保留原始 evolve 类型 —— 写进 evidence_refs 的标记，
    //    这样"它是 decision 不是 methodology"这个信息不丢。
    const origKind = String(r.kind ?? '').trim();
    // ⚠️ 2026-12-10（用户评审第 5 条）：**保留原始作用域**。
    //
    // 原来这里一律转 user 级（"evolve 没有 machine_id，转 user 才不被
    // decideAccess 挡住"）。但那把 **193 条 project 级记忆**提升成了全局可见
    // —— 含 stock-selector-v2 的 103 条、dsh-ws 的 37 条。
    //
    // 用户原话：「一个项目的特定决策被另一个项目召回并错误运用」。
    //
    // 现在按 evolve 原语义映射：
    //   scope==='user'                     → user 级（全局，本来就是）
    //   scope==='project' 且有 project 名  → **project 级**（本项目才可见）
    //   scope==='project' 但 project 为空   → user 级（它本来就是全局的）
    //
    // ⚠️ 但体系 A 的 project 级要求**同机**（decideAccess: 同机 + 同项目）。
    // evolve 没有 machine_id ⇒ 这些 project 级记忆只在本机可见，
    // 跨机器读不到。**这是对的**（别的主机不该看到另一个项目的决策）。
    const origProject = String(r.project ?? '').trim();
    const scope = r.scope === 'user'
      ? 'user'
      : (origProject ? 'project' : 'user');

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
        // ⚠️ project 级必须带 machine_id（decideAccess 比对的是机器+项目）。
        machine_id: scope === 'project' ? machineId : null,
        project: scope === 'project' ? origProject : null,
        content,
        evidence_refs: JSON.stringify([
          ...evidence, ...sources,
          origKind ? `evolve:${origKind}` : null,
        ].filter(Boolean).slice(0, 8)),
        counterexamples: JSON.stringify([]),
        related: JSON.stringify([]),
        supersedes: null,
        status: 'active',
        // ⚠️ 2026-12-10 外部 agent 修复：evolve 的 importance 是 **1–5 刻度**，
        // 体系 A 的 confidence 是 **0–1**。原样透传会写出 2~3 的越界值
        // （实测 507 条全部落在 2/3），而 enforceCapacity 按 confidence 升序
        // 挑退役对象 ⇒ 越界高值反而最晚被裁，把库里真正有证据的 active 先挤掉。
        // ⚠️ 2026-12-10（用户评审第 5 条）：**importance ≠ confidence**。
        //    重要程度不等于可信程度。
        //    ⇒ 按**类型**给基线（不声称它可信），importance 只作 ±0.1 的微调。
        confidence: Math.min(1, Math.max(0,
          (KIND_CONFIDENCE[origKind] ?? 0.4)
          + (Number(r.importance ?? 3) - 3) * 0.05)),
        origin: 'induction',
      });
      // ⚠️ 2026-12-10（用户评审第 5 条）：**accessCount ≠ used_count**。
      //
      // 体系 A 的 used_count 语义是"有证据表明被**实际运用**"；
      // evolve 的 accessCount 是"被**检索到**"。两者不是一回事。
      //
      // 映射：
      //   injected_count ← evolve 的 injectionCount（真的注入给模型看过）
      //   used_count     ← **不给**（没有"实际运用"的证据）
      //
      // 代价：分层会偏冷（这 507 条不会因为"被访问过"就升层）。
      // 但这是**诚实的** —— 没被用过的记忆本来就该冷。
      // 让它靠真实注入和真实使用慢慢升层，比继承一个语义不对的计数正确。
      db.prepare(
        `UPDATE cognition SET injected_count = ?, recall_count = ?, last_recalled_at = ?
          WHERE id = ?`,
      ).run(
        Number(r.injectionCount ?? 0),
        Number(r.accessCount ?? 0),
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
