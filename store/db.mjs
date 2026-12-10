/**
 * SQLite storage for episodes, cognition, shadow recall and five-stage telemetry.
 *
 * Uses `node:sqlite` (built into Node 22.5+, FTS5 compiled in — verified on this
 * host). It is still flagged experimental, so every SQLite call lives behind this
 * module: a future Node change means editing one file, and the derived FTS index
 * is always rebuildable from the base tables (never the only copy of anything).
 *
 * Design notes that matter more than the schema:
 *   - `episode.evidence_refs` is NOT NULL: an episode with no pointer back to the
 *     original log is unreviewable, so we refuse to store one.
 *   - `cognition.status` starts at 'candidate'; only the deterministic gate in
 *     learner/curate.mjs promotes, and it never runs on model output alone.
 *   - `stage_event` exists from day one: the diagnosis showed the current memory
 *     stack cannot answer "was this ever used", which makes any improvement claim
 *     unfalsifiable.
 * @module dsh-learning/store/db
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { encodeText, encodeQuery, tokenizeBigram, jaccard } from '../lib/bigram.mjs';
import { episodeIdsOf as resolveEpisodeIds } from '../learner/refs.mjs';

const FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS cognition_fts USING fts5(
  doc,
  content='',
  tokenize='unicode61'
);`;

// Episode text index for the researcher loop (docs/08 §3.1 `ep.search`). Contentless
// and derived exactly like cognition_fts: it can be dropped and rebuilt from
// `episode` at any time, so a tokenizer change costs a rebuild, not a migration.
const EPISODE_FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS episode_fts USING fts5(
  doc,
  content='',
  tokenize='unicode61'
);`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episode (
  episode_id    TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  machine_id    TEXT NOT NULL,
  project       TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  objective     TEXT,
  attempts      TEXT,
  result        TEXT,
  outcome       TEXT NOT NULL DEFAULT 'unknown',
  evidence_refs TEXT NOT NULL,
  memory_ids    TEXT,
  raw_bytes     INTEGER NOT NULL DEFAULT 0,
  signal        TEXT,
  observed_at   INTEGER
);
CREATE INDEX IF NOT EXISTS episode_by_session ON episode(session_id);
CREATE INDEX IF NOT EXISTS episode_by_time ON episode(machine_id, project, started_at DESC);
CREATE INDEX IF NOT EXISTS episode_unobserved ON episode(observed_at) WHERE observed_at IS NULL;

CREATE TABLE IF NOT EXISTS cognition (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  scope           TEXT NOT NULL,
  machine_id      TEXT,
  project         TEXT,
  content         TEXT NOT NULL,
  evidence_refs   TEXT NOT NULL,
  counterexamples TEXT,
  related         TEXT,
  supersedes      TEXT,
  status          TEXT NOT NULL DEFAULT 'candidate',
  revision        INTEGER NOT NULL DEFAULT 1,
  confidence      REAL NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  last_recalled_at INTEGER,
  recall_count    INTEGER NOT NULL DEFAULT 0,
  retired_reason  TEXT,
  -- 2026-12-09（审阅意见）：**把"被选中"和"被使用"拆成不同的计数**。
  --
  -- 原来的 recall_count 只有一个含义，而 nightly 的**影子召回**也会写它。
  -- 于是形成了一个正反馈：
  --   影子召回选中 → recall_count+1 → 进 hot 层 → 后续影子召回更容易选中它
  -- 这是检索机制在**强化自己的偏好**，不是真实的使用信号。
  --
  -- 四个字段各有各的语义：
  --   shadow_selected_count —— 影子召回选中次数（**模拟**，不能当使用证据）
  --   injected_count       —— 真正进入模型上下文的次数
  --   used_count           —— 有证据表明被实际运用的次数
  --   effective_count      —— 使用后确实产生有效贡献的次数
  --
  -- **hot/warm 的划分只能依据后三个**，不能用第一个。
  -- recall_count 保留为"总召回次数"的兼容读数（= shadow + injected）。
  shadow_selected_count INTEGER NOT NULL DEFAULT 0,
  injected_count       INTEGER NOT NULL DEFAULT 0,
  used_count           INTEGER NOT NULL DEFAULT 0,
  effective_count      INTEGER NOT NULL DEFAULT 0,
  last_injected_at     INTEGER,
  last_used_at         INTEGER,
  -- 2026-12-07 第 0 步：把"认知的抽象程度"和"认知的来源"拆成两个维度。
  -- 原来 kind 一个字段同时表达两件事（insight 是程度、lesson 是类型），
  -- 导致无法表达"这是一条来自类比的 insight"，也无法区分
  -- "归纳得到的 methodology" 和 "类比借来的 framework"。
  --   origin=induction → 由我们自己的经历归纳而来，走严格闸门（只许引用经历）
  --   origin=analogy   → 跨领域类比/概念重构而来，生成期开放，验证期严格
  --   origin=external  → 明确标注"不是从我们经验里长出来的"
  origin        TEXT NOT NULL DEFAULT 'induction',
  -- 2026-12-10（用户评审 P1 第 6 条）：**访问权限**（与"适用范围"分开）。
  --
  --   open       —— 默认，谁都能读（受作用域规则约束）
  --   restricted —— 私有资料，默认拒读；要读必须显式授权
  --
  -- 为什么要这个列：原来"作用域不匹配"只是**提醒**，不是**隔离** ——
  -- memory_get 按 id 直接读，别的机器/项目的认知照样返回完整正文。
  -- 需要"不该被读的内容"有一个明确的位置，而不是靠模型自觉。
  access_level  TEXT NOT NULL DEFAULT 'open'
);
CREATE INDEX IF NOT EXISTS cognition_status ON cognition(status, kind);
CREATE INDEX IF NOT EXISTS cognition_scope ON cognition(scope, machine_id, project);
-- origin 的索引在 migrate() 里建（它依赖新补的列，放在 SCHEMA 里会让老库建表就失败）。

-- 2026-12-07 第 1 步：认知之间的结构关系（一等节点，借 ARIADNE 的 Edge-as-node）。
--
-- 为什么关系要存成节点而不是 src/dst/relation 三元组：
-- 张力（tensions）需要挂元数据——谁在什么时候发现的、凭什么、后来消解了没有。
-- 三元组装不下这些。
--
-- 关系类型：
--   supports    一条认知支撑另一条（可迁移的证据关系）
--   tensions    两条认知之间存在张力（未消解的冲突）——**重构候选信号的主要来源**
--   supersedes  后者取代前者
--   analogy_of  前者是后者的跨领域类比（borrow 的结构，不是同一问题的证据）
--
-- 双时态（借 ARIADNE）：valid_from/valid_to 是"现实有效时间"，
-- found_at/resolved_at 是"关系本身的生命周期"。
CREATE TABLE IF NOT EXISTS cognition_rel (
  id            TEXT PRIMARY KEY,
  src_id        TEXT NOT NULL,
  dst_id        TEXT NOT NULL,
  relation      TEXT NOT NULL,
  -- 扎根度（借 Veritas 的 entrenchment）：由来源可靠性 + 独立佐证数 +
  -- 置信度 + 同主题内新近度算出。**不是拍脑袋的分数**，每个分量都可核验。
  weight        REAL NOT NULL DEFAULT 0,
  -- 凭什么建立这条关系（证据引用，指向 episode）
  basis         TEXT,
  -- 人话说明：这条关系是怎么看出来的
  note          TEXT,
  found_at      INTEGER NOT NULL,
  found_by      TEXT,
  resolved_at   INTEGER,
  resolution    TEXT,
  valid_from    INTEGER,
  valid_to      INTEGER,
  UNIQUE(src_id, dst_id, relation)
) WITHOUT ROWID;
-- 复合索引 (relation, src)：单节点关系查询 0.01ms（实测，见 docs/12）。
-- 朴素单列索引下同一查询要 34ms——2400 倍差距，别退回单列。
CREATE INDEX IF NOT EXISTS idx_rel_rel_src ON cognition_rel(relation, src_id);
CREATE INDEX IF NOT EXISTS idx_rel_dst ON cognition_rel(dst_id);
-- 未消解张力的部分索引——重构候选信号的查询路径。
CREATE INDEX IF NOT EXISTS idx_rel_tension_open ON cognition_rel(src_id) WHERE relation='tensions' AND resolved_at IS NULL;

${FTS_DDL}

CREATE TABLE IF NOT EXISTS recall_shadow (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  session_id  TEXT,
  query       TEXT NOT NULL,
  picked      TEXT NOT NULL,
  chars       INTEGER NOT NULL,
  would_inject INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS stage_event (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  episode_id   TEXT,
  cognition_id TEXT,
  stage        TEXT NOT NULL,
  signal       TEXT,
  value        REAL
);
CREATE INDEX IF NOT EXISTS stage_event_stage ON stage_event(stage, at DESC);

-- One row per session whose episodes have been learned as a unit (docs/08 §2.3).
-- learned_until is the max ended_at of the episodes covered: a session is only
-- re-learned when it grows past that watermark, which is what makes the nightly
-- run O(new work) instead of O(history).
CREATE TABLE IF NOT EXISTS sessions_learned (
  session_id      TEXT PRIMARY KEY,
  machine_id      TEXT NOT NULL,
  project         TEXT NOT NULL,
  learned_until   INTEGER NOT NULL,
  episodes_learned INTEGER NOT NULL DEFAULT 0,
  learned_at      INTEGER NOT NULL,
  digest_mode     TEXT,
  notes           TEXT
);

-- Every research turn is kept: the question the model asked (its own words), the
-- tool it chose, what came back, and the conclusion. Without this, "the associator
-- works" is unfalsifiable (docs/08 §3.4).
CREATE TABLE IF NOT EXISTS research_trail (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  seed_kind    TEXT,
  seed_ref     TEXT,
  question     TEXT,
  round        INTEGER NOT NULL DEFAULT 0,
  tool         TEXT,
  args         TEXT,
  hits         INTEGER,
  note         TEXT,
  conclusion   TEXT,
  cognition_id TEXT
);
CREATE INDEX IF NOT EXISTS research_trail_seed ON research_trail(seed_ref, at DESC);

CREATE TABLE IF NOT EXISTS checkpoint (
  machine_id TEXT NOT NULL,
  project    TEXT NOT NULL,
  last_time  INTEGER NOT NULL DEFAULT 0,
  last_session TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project)
);

-- 2026-12-07 修 P1-3 的第二版：水位线（last_time）语义**不适用于乱序回填**。
--
-- 症状：回填 984 个归档会话时，轮 0 inserted 523，轮 1-7 inserted 全是 0——
-- 每轮都重新处理同一批文件，永远推进不了。
--
-- 原因：checkpoint 记的是 MAX(last_time)。回填按 mtime **升序**处理旧文件
-- （降序会卡住，见 collector/collect.mjs 的排序注释），但升序处理旧文件
-- **不会让 MAX(last_time) 前进**——水位线只对"单调递增的新文件流"有效。
-- 于是那些文件永远被判定为 stale，每轮重跑。
--
-- 正确做法：显式记录**已采集的文件路径**。这是幂等去重的真实依据
-- （episode_id 去重只是结果，不是判据）。
CREATE TABLE IF NOT EXISTS collected_file (
  path       TEXT PRIMARY KEY,
  machine_id TEXT,
  project    TEXT,
  mtime      REAL,
  size       INTEGER,
  episodes   INTEGER DEFAULT 0,
  attempts   INTEGER DEFAULT 0,
  collected_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collected_file_machine ON collected_file(machine_id);

-- 2026-12-07 修审阅 #1：**采集失败的文件必须能重试**。
-- 旧实现失败时也写 collected_file，于是解析失败的文件被永久标记"已采集"
-- → 那个会话的经历永远拿不到。现在失败单独记，带尝试次数；
-- 超过上限（默认 3）就不再重试，免得毒文件每晚都试一遍。
CREATE TABLE IF NOT EXISTS collected_file_fail (
  path         TEXT PRIMARY KEY,
  machine_id   TEXT,
  project      TEXT,
  reason       TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  mtime        REAL,
  size         INTEGER,
  last_failed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collected_fail_machine ON collected_file_fail(machine_id);

-- 2026-12-10：认知线索（方案 §5-2「认知线索的记录」）。
--
-- ## 它是什么
--
-- Agent 在**正常任务中**形成的新联想、观察到的矛盾、或"现有框架解释不足"的
-- 感觉，随手存下来。它是**研究材料**，不是新的 active 方法论。
--
-- ## 为什么单独一张表，而不是塞进 cognition
--
-- 1. **它不是认知**。cognition 的每一行都受闸门约束（证据、去重、容量、晋升），
--    而线索按方案原文"没有价值的线索可以合并、暂缓，不必全部升级为研究任务"
--    —— 把它塞进 cognition 会让候选池被噪声淹没，也会让"未验证的联想"看起来
--    像"待验证的认识"。
-- 2. **它的生命周期不同**：线索有 status（pending / merged / deferred / promoted），
--    认知有 candidate / active / retired / superseded。
-- 3. **它有独立的溯源字段**：related_refs（可能相关的已有认知或经历）——
--    认知的证据字段是"证明它成立"，线索的这个字段是"它可能跟什么有关"，
--    语义相反，不能混。
--
-- ## 字段对应方案原文
--
--   关联项目/任务 → project / task_ref
--   原始问题     → question
--   简述         → content
--   可能相关的已有认知或经历 → related_refs
--   提出时间     → created_at
--
-- ## 状态机
--
--   pending   —— 新线索，等研究材料
--   merged    —— 已被某条认知吸收（merged_into 指向那条认知）
--   deferred  —— 明确暂缓（暂缓不是丢弃；材料没到）
--   promoted  —— 已升级为研究种子（seeded_at 有值）
--
-- ⚠️ status 只有 pending 的线索会被 nightly 的研究循环当作材料读。
-- 暂缓和已合并的线索不再进入材料——否则每晚会重复读同一批线索。
CREATE TABLE IF NOT EXISTS cognition_note (
  id            TEXT PRIMARY KEY,
  machine_id    TEXT NOT NULL,
  project       TEXT,
  task_ref      TEXT,
  question      TEXT NOT NULL,
  content       TEXT NOT NULL,
  related_refs  TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL DEFAULT 'pending',
  merged_into   TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  seeded_at     INTEGER,
  deferred_at   INTEGER,
  -- 同一条线索被反复提出的次数（幂等写入走"强化"而不是新建）。
  count         INTEGER NOT NULL DEFAULT 1,
  -- 暂缓的原因（2026-12-10 用户评审 P1 第 3 条）：
  --   no_conclusion    —— 研究跑完了，但没找到答案（可能是真的没价值）
  --   budget_exhausted —— 预算/轮数用完了，没查成
  --   provider_failed  —— 模型服务故障，没查成
  -- 后两种是"没查成"而不是"没价值"，必须能区分，否则永远不会被重试。
  defer_reason  TEXT
);
CREATE INDEX IF NOT EXISTS idx_note_scope ON cognition_note(machine_id, project, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_note_status ON cognition_note(status, created_at DESC);

-- 2026-12-10：反思机会事件（方案 §6.3 的最小事件契约）。
--
-- 事件 = **反思的机会**，不是反思本身。方案 §6.1："事件提供反思机会，
-- 而非强制重构。"
--
-- 合并规则（§6.3）："同一阶段、同一瓶颈的重复通知应合并；只有新的实践、
-- 结果或认知材料出现时才重新考虑。不要将未变化的难题每天重复提交给模型。"
-- ⇒ id 由 (项目, 阶段/任务, 类型) 决定；内容指纹变了才算"有新材料"。
CREATE TABLE IF NOT EXISTS reflection_opportunity (
  id              TEXT PRIMARY KEY,
  agent_scope     TEXT NOT NULL DEFAULT 'user',
  project_id      TEXT,
  task_or_stage_id TEXT,
  type            TEXT NOT NULL,
  summary         TEXT NOT NULL,
  evidence_refs   TEXT NOT NULL DEFAULT '[]',
  -- 内容指纹：摘要 + 证据引用。变了 = 有了新实践/结果/材料。
  digest          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  -- 重复通知的次数（合并后只加强计数，不重复提交给模型）。
  count           INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_opp_status ON reflection_opportunity(status, updated_at ASC);
CREATE INDEX IF NOT EXISTS idx_opp_project ON reflection_opportunity(project_id, type);

-- 2026-12-10（用户审阅 §5-4）：**项目身份与别名映射**。
--
-- ## 为什么不用字符串包含匹配
--
-- 原来材料加载器用"项目名互相包含"来判断"是不是同一个项目"。
-- 实测两个反例：
--   - 「g1-textbook」（事件里写的）与「g1」（库里的）匹配不上 ⇒ 定向加载失效
--   - 「foo」 与 「foobar」 会互相包含 ⇒ **错误匹配到别的项目**
--
-- ⇒ 改成**显式的别名表**：别名 → 规范项目名。查不到就是查不到，
-- 不猜。查不到时宁可少加载，也不加载错项目的材料。
CREATE TABLE IF NOT EXISTS project_alias (
  machine_id       TEXT NOT NULL,
  alias           TEXT NOT NULL,
  canonical_project TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (machine_id, alias)
);
CREATE INDEX IF NOT EXISTS idx_project_alias_canon ON project_alias(canonical_project);
`;

export function openStore(dbPath, { readonly = false } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly: readonly });
  if (!readonly) {
    // 顺序要紧（2026-12-07 实测，两个方向都会炸）：
    //   SCHEMA 里含依赖新列的索引（cognition_origin），老库上直接 exec 会
    //     "no such column: origin"；
    //   但先 migrate 的话，新库会 "no such table: sessions_learned"
    //     （migrate 要读表结构）。
    // 解法：建表 → 补列 → 再跑整段 SCHEMA（补列后的索引就能建了）。
    db.exec(SCHEMA);
    db.exec(EPISODE_FTS_DDL);
    migrate(db);
    db.exec(SCHEMA);
  }
  return db;
}

/**
 * In-place migrations for columns added after a table shipped.
 *
 * learn_state answers the review's §4: a session whose episodes are all "observed"
 * is not necessarily "understood". Four states, set at write time:
 *   understood - the model produced candidates, or explicitly said NONE on full input
 *   partial    - part of the input was refused by the provider (blockedChunks > 0)
 *   blocked    - the provider refused everything; nothing was learned
 *   empty      - nothing observable (all turns were empty/aborted)
 */
function migrate(db) {
  const cols = db.prepare('SELECT name FROM pragma_table_info(?)').all('sessions_learned').map((r) => r.name);
  if (!cols.includes('learn_state')) db.exec("ALTER TABLE sessions_learned ADD COLUMN learn_state TEXT");
  // 2026-12-07 第 0 步：cognition 加 origin 列（来源维度）。
  // CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，必须显式 ALTER。
  const cogCols = db.prepare('SELECT name FROM pragma_table_info(?)').all('cognition').map((r) => r.name);
  if (!cogCols.includes('origin')) {
    db.exec("ALTER TABLE cognition ADD COLUMN origin TEXT NOT NULL DEFAULT 'induction'");
  }
  // origin 的索引**必须在这里建**（它依赖刚补的列）。放在 SCHEMA 里会让老库
  // 在建表阶段就报 "no such column: origin"——实测踩过。
  db.exec("CREATE INDEX IF NOT EXISTS cognition_origin ON cognition(origin, status)");
  // collected_file.attempts：采集次数（区分"第一次采"与"增长后重采"）。
  const cfCols = db.prepare('SELECT name FROM pragma_table_info(?)').all('collected_file').map((r) => r.name);
  if (!cfCols.includes('attempts')) {
    db.exec("ALTER TABLE collected_file ADD COLUMN attempts INTEGER DEFAULT 0");
  }
  // 2026-12-09：使用计数分列（影子选中 / 真正注入 / 被使用 / 有效贡献）。
  // CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，必须显式 ALTER。
  for (const [col, ddl] of [
    ['shadow_selected_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['injected_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['used_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['effective_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_injected_at', 'INTEGER'],
    ['last_used_at', 'INTEGER'],
  ]) {
    if (!cogCols.includes(col)) {
      db.exec(`ALTER TABLE cognition ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS cognition_usage ON cognition(used_count, effective_count)");
  // 2026-12-10（用户评审第 6 条的延伸）：**认知的生命周期判定**。
  //
  // 原来只有 status（candidate/active/retired）+ retired_reason，
  // 容量压力下只有"退役 / 不退役"两个选择 ——
  // 而用户要的五种情况里，**只有两种该动库**：
  //
  //   | 情况        | 正确处理   | 动库？  |
  //   |------------|-----------|---------|
  //   | 长期未使用   | 降低活跃度  | ✘       |
  //   | 内容重复     | 合并、归纳  | ✘（合并时）|
  //   | 认识过时     | 标记失效    | ✔       |
  //   | 被新证据否定 | 修订或退役  | ✔       |
  //   | 当前不相关   | 退出工作记忆 | ✘       |
  //
  // ⇒ lifecycle 记录"这条认知当前处于哪种状态"，
  //   让"未使用"与"不相关"**不必**通过退役来表达。
  //
  //   - NULL/'unknown'  —— 还没判定
  //   - 'current'       —— 仍然成立
  //   - 'cooling'       —— 长期未使用（活跃度降低，但**没有失效**）
  //   - 'duplicate'     —— 与别的认知重复（待合并）
  //   - 'stale'         —— 认识过时（**可退役**）
  //   - 'superseded'    —— 被新证据否定（**可退役或修订**）
  //
  // ⚠️ lifecycle **不改变 status** —— status='active' 仍可被召回；
  //   "冷却"的那条在**分层**上落到 cold（靠 effective_count / idle 体现）。
  if (!cogCols.includes('lifecycle')) {
    db.exec("ALTER TABLE cognition ADD COLUMN lifecycle TEXT");
  }
  if (!cogCols.includes('lifecycle_reason')) {
    db.exec("ALTER TABLE cognition ADD COLUMN lifecycle_reason TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS cognition_lifecycle ON cognition(lifecycle, status)");
  // 2026-12-10：认知线索表的 count 列（同一联想被反复提出的次数）。
  // CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，必须显式 ALTER。
  const noteCols = db.prepare('SELECT name FROM pragma_table_info(?)').all('cognition_note').map((r) => r.name);
  if (noteCols.length && !noteCols.includes('count')) {
    db.exec("ALTER TABLE cognition_note ADD COLUMN count INTEGER NOT NULL DEFAULT 1");
  }
  if (noteCols.length && !noteCols.includes('defer_reason')) {
    db.exec("ALTER TABLE cognition_note ADD COLUMN defer_reason TEXT");
  }
  // 2026-12-10：cognition 加 access_level 列（访问权限，与适用范围分开）。
  if (!cogCols.includes('access_level')) {
    db.exec("ALTER TABLE cognition ADD COLUMN access_level TEXT NOT NULL DEFAULT 'open'");
  }
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}

/** Upsert one episode. Returns 'inserted' | 'updated' | 'unchanged'. */
export function upsertEpisode(db, ep) {
  const existing = db
    .prepare('SELECT episode_id, ended_at, result, outcome FROM episode WHERE episode_id = ?')
    .get(ep.episode_id);
  if (existing) {
    if (existing.ended_at === ep.ended_at && existing.outcome === ep.outcome
        && existing.result === ep.result) {
      return 'unchanged';
    }
    db.prepare(
      `UPDATE episode SET ended_at=?, objective=?, attempts=?, result=?, outcome=?,
         evidence_refs=?, raw_bytes=? WHERE episode_id=?`,
    ).run(ep.ended_at, ep.objective, ep.attempts, ep.result, ep.outcome,
      ep.evidence_refs, ep.raw_bytes, ep.episode_id);
    return 'updated';
  }
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, evidence_refs, memory_ids, raw_bytes, signal)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(ep.episode_id, ep.session_id, ep.machine_id, ep.project, ep.started_at, ep.ended_at,
    ep.objective, ep.attempts, ep.result, ep.outcome, ep.evidence_refs, ep.memory_ids ?? null,
    ep.raw_bytes, ep.signal ?? null);
  return 'inserted';
}

/** Insert a cognition row + its FTS index entry. */
export function insertCognition(db, rec) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO cognition(id, kind, scope, machine_id, project, content, evidence_refs,
       counterexamples, related, supersedes, status, revision, confidence, created_at, updated_at,
       origin, access_level)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(rec.id, rec.kind, rec.scope, rec.machine_id ?? null, rec.project ?? null, rec.content,
    rec.evidence_refs, rec.counterexamples ?? null, rec.related ?? null, rec.supersedes ?? null,
    rec.status ?? 'candidate', 1, rec.confidence ?? 0, now, now,
    rec.origin ?? 'induction', rec.access_level ?? 'open');
  indexCognition(db, rec);
  return rec.id;
}

function indexCognition(db, rec) {
  const doc = encodeText(rec.content, rec.kind, rec.scope, rec.project ?? '');
  db.prepare("INSERT INTO cognition_fts(rowid, doc) VALUES((SELECT rowid FROM cognition WHERE id=?), ?)")
    .run(rec.id, doc);
}

/**
 * Rebuild the derived FTS index from base rows.
 *
 * The index is `content=''` (contentless): FTS5 refuses DELETE on it, so a rebuild
 * DROPs and recreates instead. That is the whole point of keeping it derived — it
 * can always be regenerated from `cognition`, and a schema/tokenizer change costs
 * one rebuild rather than a migration.
 */
export function rebuildIndex(db) {
  db.exec('DROP TABLE IF EXISTS cognition_fts');
  db.exec(FTS_DDL);
  const rows = db.prepare('SELECT id, content, kind, scope, project FROM cognition').all();
  for (const r of rows) {
    db.prepare('INSERT INTO cognition_fts(rowid, doc) VALUES((SELECT rowid FROM cognition WHERE id=?), ?)')
      .run(r.id, encodeText(r.content, r.kind, r.scope, r.project ?? ''));
  }
  return rows.length;
}

/**
 * Deterministic near-duplicate lookup: returns the closest existing row above
 * `threshold` (0 when none). Used both to reinforce (same understanding seen
 * again) and to refuse redundant writes.
 */
export function findNearDuplicate(db, content, { scope, machine_id = null, project = null, threshold = 0.7 } = {}) {
  const rows = db
    .prepare(
      `SELECT id, content, scope, machine_id, project, status FROM cognition
        WHERE status IN ('candidate','active') AND scope = ?
          AND (machine_id IS NULL OR machine_id = ?)`,
    )
    .all(scope, machine_id ?? '');
  const target = new Set(tokenizeBigram(content));
  let best = null;
  for (const row of rows) {
    const sim = jaccard(target, new Set(tokenizeBigram(row.content)));
    if (sim >= threshold && (!best || sim > best.sim)) best = { ...row, sim };
  }
  return best;
}

/** FTS + scope-filtered recall. Returns rows with a match score. */
/**
 * 统一检索入口（§3.4：不同类型共用同一个入口）。
 *
 * `statuses` 默认只给 active —— 普通任务不该看到候选/失效认识。
 * 研究/审计时可以显式放宽，但**调用方必须自己标记状态**，不能把
 * candidate 当已成立事实用（审阅 §3.3 约束 4）。
 */
export function searchCognition(db, query, {
  limit = 10,
  machine_id = null,
  project = null,
  statuses = ['active'],
  kinds = null,
} = {}) {
  const expr = encodeQuery(query);
  if (expr === '') return [];
  const st = (statuses ?? ['active']).filter(Boolean);
  if (st.length === 0) return [];
  const statusSql = st.map(() => '?').join(',');
  const kindSql = kinds && kinds.length ? ` AND c.kind IN (${kinds.map(() => '?').join(',')})` : '';
  const rows = db
    .prepare(
      `SELECT c.id, c.kind, c.scope, c.machine_id, c.project, c.content, c.status,
              c.confidence, c.last_recalled_at, c.recall_count, c.access_level,
              bm25(cognition_fts) AS score
         FROM cognition_fts
         JOIN cognition c ON c.rowid = cognition_fts.rowid
        WHERE cognition_fts MATCH ? AND c.status IN (${statusSql})${kindSql}
        ORDER BY score LIMIT ?`,
    )
    .all(expr, ...st, ...(kinds && kinds.length ? kinds : []), limit * 4);
  // 2026-12-10（用户评审 P1 第 6 条）：搜索也过**访问权限**。
  //
  // ⚠️ 但这里**不套 scopeVisible** —— 那会砍掉跨项目的可迁移认识
  // （一条 methodology 正是要能跨项目用）。scopeVisible 是"适用范围"，
  // 搜索结果里带着 scope/machine_id/project，模型能看到"这条来自别的项目"。
  //
  // 真正的隔离在 decideAccess：别的机器的 env_fact 根本不该被搜出来。
  const visible = rows.filter((r) => decideAccess(r, { machine_id, project }).allowed);
  return visible.slice(0, limit);
}

/**
 * 按 id 取一条认知的完整记录（memory.get 用）。
 *
 * 不做作用域过滤 —— 调用方拿到 id 说明它已经见过这条（或来自审计）。
 * 但**必须把 status/scope 一起返回**，让调用方知道它可不可当事实用。
 */
export function getCognition(db, id) {
  const row = db
    .prepare(
      // ⚠️ 没有 boundary 列 —— 认知表里表达"边界/反例"的字段是
      // counterexamples（重构产出的 boundary 会拼进 content，见 learner/）。
      `SELECT id, kind, scope, machine_id, project, content, counterexamples,
              evidence_refs, related, supersedes, status, revision, confidence, origin,
              access_level,
              created_at, updated_at, last_recalled_at, recall_count, retired_reason,
              shadow_selected_count, injected_count, used_count, effective_count,
              last_injected_at, last_used_at
         FROM cognition WHERE id = ?`,
    )
    .get(id);
  if (!row) return null;
  let refs = [];
  try { refs = JSON.parse(row.evidence_refs || '[]'); } catch { refs = []; }
  return { ...row, evidence_refs: refs };
}

/**
 * 一条认知的结构关系邻居（memory.get 的 relations 展开）。
 *
 * 只返回**真实存在**的对端节点摘要：关系表里可能有指向已删除/已归档节点的
 * 悬空边，直接返回裸 id 对模型没有价值。
 *
 * 2026-12-10（用户评审 P1 第 6 条）：**邻居也要过访问权限** ——
 * 否则"get 一条可读的 + relations"就能把不可读的邻居顺带拉出来。
 * 不可读的邻居只保留 id 与关系，正文隐去。
 */
export function cognitionNeighbors(db, id, { limit = 12, accessCtx = null } = {}) {
  const rels = relationsOf(db, id);
  const out = [];
  for (const rel of rels.slice(0, limit)) {
    const otherId = rel.src_id === id ? rel.dst_id : rel.src_id;
    const other = db
      .prepare('SELECT id, kind, status, scope, machine_id, project, access_level, substr(content, 1, 160) AS content FROM cognition WHERE id = ?')
      .get(otherId);
    if (!other) continue;   // 悬空边不返回
    const access = accessCtx ? decideAccess(other, accessCtx) : { allowed: true, reason: 'no_access_ctx' };
    if (!access.allowed) {
      out.push({
        relation: rel.relation,
        direction: rel.src_id === id ? 'out' : 'in',
        weight: rel.weight,
        basis: rel.basis ?? '',
        resolved_at: rel.resolved_at ?? null,
        denied: true,
        access_reason: access.reason,
        node: { id: other.id, kind: other.kind, status: other.status, content: null },
      });
      continue;
    }
    out.push({
      relation: rel.relation,
      direction: rel.src_id === id ? 'out' : 'in',
      weight: rel.weight,
      basis: rel.basis ?? '',
      resolved_at: rel.resolved_at ?? null,
      denied: false,
      node: {
        id: other.id, kind: other.kind, status: other.status, content: other.content,
      },
    });
  }
  return out;
}

/**
 * Hard visibility rules — the fix for the diagnosis finding "F3/F5: no machine
 * dimension, project-domain filter hides cross-project knowledge".
 *   machine scope : only the same machine (never leak another host's paths)
 *   project scope : same machine AND same project
 *   user scope    : everywhere
 */
export function scopeVisible(row, { machine_id = null, project = null } = {}) {
  if (row.scope === 'user') return true;
  if (row.scope === 'machine') return row.machine_id === machine_id;
  if (row.scope === 'project') {
    return row.machine_id === machine_id && (row.project === project || row.project === '*');
  }
  return false;
}

// ─────────────────── 访问权限（与"适用范围"是两件事）───────────────────
//
// 用户 2026-12-10 评审 P1 第 6 条指出的问题：
// `memory_get` 按 id 直接读，别的机器/项目的认知**照样返回完整内容**，
// 只附一条"作用域不匹配"的提醒。
//
// ⇒ 作用域限制当时只是**适用性提醒**，不是**访问隔离**。
//
// ## 两个概念必须分开
//
// | 概念 | 含义 | 谁来判 |
// |---|---|---|
// | **访问权限** | 这个 Agent 有没有权读这条内容的正文 | `decideAccess` |
// | **适用范围** | 这条内容是否适用于当前环境 | `scopeVisible` |
//
// 一条认知可以"有权读"但"不适用"（跨项目的方法论：能读，但别直接照搬）。
// 反过来，"不适用"绝不能推出"无权读" —— 那是把提醒当权限，
// 结果就是 Agent 拿不到它需要的材料。
//
// ## 为什么跨项目要放开一部分
//
// 方案 §7 说"跨项目方法论研究可以允许读取其他项目的部分认知"。
// 一条 `methodology`（可迁移的方法）在项目 A 里学出来，
// 正是它能对项目 B 有用的原因 —— 按项目一刀切禁止，就把迁移性掐死了。
//
// ## 但环境事实绝不跨机
//
// `env_fact` 装的是路径、端口、服务名。跨机读它等于泄漏另一台主机的
// 文件系统布局（docs/05 F3 的原始判断）。
//
// ## 私有资料
//
// `access_level='restricted'` 的行默认**拒读**。这不是完整的权限系统，
// 但它给了"不该被读的内容"一个明确的位置 —— 而不是靠模型自觉。

/**
 * 可跨项目读取的 kind。
 *
 * 这些是关于**怎么做**的认识（教训/洞见/方法论/框架/做法/待验证假设），
 * 不是关于**东西在哪**的事实。
 */
export const TRANSFERABLE_KINDS = new Set([
  'lesson', 'insight', 'methodology', 'framework', 'procedure', 'hypothesis',
]);

/** 装的是本机/本项目具体事实的 kind —— 不跨机。 */
export const LOCAL_KINDS = new Set(['env_fact']);

/**
 * 决定能不能读这条认知的正文。
 *
 * @param {object} row - cognition 行（需要 scope / kind / machine_id / project）
 * @param {object} ctx - { machine_id, project, allowRestricted, restrictedIds }
 * @returns {{allowed:boolean, reason:string}}
 */
export function decideAccess(row, ctx = {}) {
  const {
    machine_id = null, project = null,
    allowRestricted = false, restrictedIds = null,
  } = ctx;

  if (!row) return { allowed: false, reason: 'no_such_row' };

  // 私有资料：默认拒读，除非显式授权。
  const level = String(row.access_level ?? 'open');
  if (level !== 'open') {
    const allowlisted = Array.isArray(restrictedIds) && restrictedIds.includes(row.id);
    if (!allowRestricted && !allowlisted) {
      return { allowed: false, reason: `restricted:${level}` };
    }
  }

  // 用户级：全局可读（用户偏好就是要到处生效）。
  if (row.scope === 'user') return { allowed: true, reason: 'user_scope' };

  const sameMachine = !row.machine_id || row.machine_id === machine_id;

  if (!sameMachine) {
    // 别的机器：环境事实绝不读（路径/端口会泄漏那台主机的布局）。
    if (LOCAL_KINDS.has(row.kind)) {
      return { allowed: false, reason: 'foreign_machine_env_fact' };
    }
    // 可迁移的认识可以读 —— 但"适用性"另说（scopeVisible 会给出 false）。
    if (TRANSFERABLE_KINDS.has(row.kind)) {
      return { allowed: true, reason: 'cross_machine_transferable' };
    }
    return { allowed: false, reason: 'foreign_machine' };
  }

  // 同机：machine 级全局可读。
  if (row.scope === 'machine') return { allowed: true, reason: 'machine_scope' };

  // 同机 project 级：同项目可读；跨项目只有可迁移的 kind 可读。
  if (row.project === null || row.project === '*' || row.project === project) {
    return { allowed: true, reason: 'same_project' };
  }
  if (TRANSFERABLE_KINDS.has(row.kind)) {
    return { allowed: true, reason: 'cross_project_transferable' };
  }
  return { allowed: false, reason: 'other_project' };
}

export function recordStage(db, { episode_id = null, cognition_id = null, stage, signal = null, value = null }) {
  db.prepare('INSERT INTO stage_event(at, episode_id, cognition_id, stage, signal, value) VALUES(?,?,?,?,?,?)')
    .run(Date.now(), episode_id, cognition_id, stage, signal, value);
}

export function stageCounts(db) {
  return db.prepare('SELECT stage, COUNT(*) AS n FROM stage_event GROUP BY stage').all();
}

export function listUnobservedEpisodes(db, limit = 20) {
  return db
    .prepare('SELECT * FROM episode WHERE observed_at IS NULL ORDER BY started_at ASC LIMIT ?')
    .all(limit);
}

export function markEpisodeObserved(db, episodeId) {
  db.prepare('UPDATE episode SET observed_at = ? WHERE episode_id = ?').run(Date.now(), episodeId);
}

export function getCheckpoint(db, machineId, project) {
  return db.prepare('SELECT * FROM checkpoint WHERE machine_id=? AND project=?').get(machineId, project);
}

export function setCheckpoint(db, machineId, project, { last_time, last_session = null }) {
  db.prepare(
    `INSERT INTO checkpoint(machine_id, project, last_time, last_session, updated_at)
     VALUES(?,?,?,?,?)
     ON CONFLICT(machine_id, project) DO UPDATE SET
       last_time = MAX(checkpoint.last_time, excluded.last_time),
       last_session = excluded.last_session,
       updated_at = excluded.updated_at`,
  ).run(machineId, project, last_time, last_session, Date.now());
}

// ── 已采集文件登记（2026-12-07）────────────────────────────────────────
// 水位线（checkpoint.last_time）只对"单调递增的新文件流"有效；
// 乱序回填（按 mtime 升序补旧文件）不会让水位线前进 → 回填卡死。
// 显式登记路径才是幂等去重的真实依据。

export function markFileCollected(db, path, { machine_id = null, project = null, mtime = 0, size = 0, episodes = 0 }) {
  db.prepare(
    `INSERT INTO collected_file(path, machine_id, project, mtime, size, episodes, collected_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(path) DO UPDATE SET
       mtime = excluded.mtime,
       size = excluded.size,
       episodes = excluded.episodes,
       attempts = collected_file.attempts + 1,
       collected_at = excluded.collected_at`,
  ).run(path, machine_id, project, mtime, size, episodes, Date.now());
}

/**
 * 登记一次**采集失败**——不写 collected_file（失败的文件必须能重试）。
 *
 * 2026-12-07 修审阅 #1：旧实现失败时也 markFileCollected，
 * 于是**解析失败的文件被永久标记为"已采集"** → 那个会话的经历永远拿不到。
 * 现在失败单独记在 collected_file_fail，带尝试次数与原因，
 * 超过上限就不再重试（免得毒文件每晚都试一遍）。
 */
export function markFileFailed(db, path, { machine_id = null, project = null, reason = '', mtime = 0, size = 0 }) {
  db.prepare(
    `INSERT INTO collected_file_fail(path, machine_id, project, reason, attempts, mtime, size, last_failed_at)
     VALUES(?,?,?,?,1,?,?,?)
     ON CONFLICT(path) DO UPDATE SET
       reason = excluded.reason,
       attempts = collected_file_fail.attempts + 1,
       last_failed_at = excluded.last_failed_at`,
  ).run(path, machine_id, project, String(reason ?? '').slice(0, 200), mtime, size, Date.now());
}

/** 失败次数达上限的文件不再重试（毒文件不该每晚都试）。 */
export function failedPaths(db, machineId = null, { maxAttempts = 3 } = {}) {
  const rows = machineId
    ? db.prepare('SELECT path FROM collected_file_fail WHERE attempts >= ? AND (machine_id = ? OR machine_id IS NULL)').all(maxAttempts, machineId)
    : db.prepare('SELECT path FROM collected_file_fail WHERE attempts >= ?').all(maxAttempts);
  return new Set(rows.map((r) => r.path));
}

/**
 * 已采集文件的元信息（path → { size, mtime, episodes }）。
 * 用来判断"文件是否还在增长"——活动会话首次采集后新追加的经历不能再丢。
 */
export function collectedFileMeta(db, machineId = null) {
  const rows = machineId
    ? db.prepare('SELECT path, size, mtime, episodes FROM collected_file WHERE machine_id = ? OR machine_id IS NULL').all(machineId)
    : db.prepare('SELECT path, size, mtime, episodes FROM collected_file').all();
  return new Map(rows.map((r) => [r.path, r]));
}

export function collectedPaths(db, machineId = null) {
  const rows = machineId
    ? db.prepare('SELECT path FROM collected_file WHERE machine_id = ? OR machine_id IS NULL').all(machineId)
    : db.prepare('SELECT path FROM collected_file').all();
  return new Set(rows.map((r) => r.path));
}

export function collectedFileStats(db) {
  const row = db.prepare(
    'SELECT COUNT(*) AS n, COALESCE(SUM(episodes),0) AS eps FROM collected_file',
  ).get();
  return { files: row.n, episodes: row.eps };
}

// ─────────────────── 认知关系（第 1 步）───────────────────
//
// 认知之间不再是孤立的：它们有支撑、有张力、有取代、有类比。
// 这不是装饰——"体系性矛盾"是认知重构的候选信号，而矛盾必须**有地方表达**，
// 否则只能靠扫 5864 条 episode 去猜。
//
// 扎根度（weight）借 Veritas 的 entrenchment 思想，但只用**可核验**的量：
//   独立佐证数（不是轮数——同一批数据跑三遍不是三次佐证）
//   + 证据来源的可靠性
//   + 模型自己的置信度
//   + 同主题内的新近度（不同主题之间不比新近度）
// 目的是让"强认知不能被弱认知污染"成为**算出来的**结论，而不是约定。

/** 关系类型。analogy_of 是"借来的结构"，不是同一问题的证据——两者不能混。 */
export const RELATIONS = ['supports', 'tensions', 'supersedes', 'analogy_of'];

/** 建一条关系。同一对 (src,dst,relation) 幂等——重复调用只更新权重与依据。 */
export function addRelation(db, {
  src_id, dst_id, relation = 'supports', weight = 0, basis = null, note = null,
  valid_from = null, valid_to = null,
}) {
  if (!RELATIONS.includes(relation)) {
    throw new Error(`未知关系类型 ${relation}（允许：${RELATIONS.join(', ')}）`);
  }
  const id = `rel_${src_id}_${relation}_${dst_id}`.replace(/[^A-Za-z0-9_]/g, '');
  db.prepare(
    `INSERT INTO cognition_rel(id,src_id,dst_id,relation,weight,basis,note,
                               found_at,valid_from,valid_to)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       weight = excluded.weight,
       basis = COALESCE(excluded.basis, cognition_rel.basis),
       note = COALESCE(excluded.note, cognition_rel.note)`,
  ).run(id, src_id, dst_id, relation, Number(weight) || 0, basis, note,
    Date.now(), valid_from, valid_to);
  return id;
}

/** 关系的一端（可按 relation 过滤）。 */
export function relationsOf(db, cognitionId, { relation = null, includeResolved = false } = {}) {
  const where = ['(src_id = ? OR dst_id = ?)'];
  const args = [cognitionId, cognitionId];
  if (relation) { where.push('relation = ?'); args.push(relation); }
  if (!includeResolved) where.push('resolved_at IS NULL');
  return db.prepare(
    `SELECT * FROM cognition_rel WHERE ${where.join(' AND ')} ORDER BY weight DESC, found_at DESC`,
  ).all(...args);
}

/** 未消解的张力（重构候选信号的主要来源）。 */
export function openTensions(db, { limit = 100 } = {}) {
  return db.prepare(
    `SELECT * FROM cognition_rel WHERE relation = 'tensions' AND resolved_at IS NULL
      ORDER BY weight DESC, found_at DESC LIMIT ?`,
  ).all(limit);
}

/**
 * 张力聚集：**同一个认知**牵涉多条未消解张力 = 该认知处在一个矛盾网络里。
 *
 * 这是"体系性难题"最直接的信号——不是"这件事失败了几次"，
 * 而是"现有认知之间对不上，而且不止一处"。
 */
export function tensionClusters(db, { minCount = 2, limit = 50 } = {}) {
  return db.prepare(
    `SELECT src_id AS cognition_id, COUNT(*) AS tension_count,
            GROUP_CONCAT(DISTINCT dst_id) AS others
       FROM cognition_rel
      WHERE relation = 'tensions' AND resolved_at IS NULL
      GROUP BY src_id
     HAVING COUNT(*) >= ?
      ORDER BY tension_count DESC, MAX(weight) DESC
      LIMIT ?`,
  ).all(minCount, limit);
}

/** 标记张力已消解（不删除——关系的历史本身是有价值的）。 */
export function resolveRelation(db, relationId, resolution) {
  db.prepare(
    `UPDATE cognition_rel SET resolved_at = ?, resolution = ? WHERE id = ?`,
  ).run(Date.now(), String(resolution ?? '').slice(0, 400), relationId);
  return true;
}

/**
 * 算一条认知的扎根度（entrenchment）。
 *
 * 四个分量，全部可核验：
 *   独立佐证数  —— **独立**的 episode 数（不同 session），不是引用条数
 *   来源可靠性  —— 证据来自什么来源（自己观察 > 引用他人 > 模型自述）
 *   置信度      —— 模型自己给的 confidence
 *   新近度      —— 只在同一主题内比较（不同主题的新近度没有可比性）
 *
 * @returns {{ weight: number, parts: object }}
 */
export function entrenchment(db, cognitionId, { now = Date.now() } = {}) {
  const row = db.prepare('SELECT * FROM cognition WHERE id = ?').get(cognitionId);
  if (!row) return { weight: 0, parts: {} };
  let refs = [];
  try { refs = JSON.parse(row.evidence_refs ?? '[]'); } catch { refs = []; }

  // 引用 → episode 的解析必须走 learner/refs.mjs 的区间定位，
  // 不能直接拿 ref 当 episode_id——库里两种格式并存（session:seq 与 session#tN），
  // 直接匹配的结果是 corroborations 全为 0（实测 158 条引用全部落空）。
  const episodeIds = resolveEpisodeIds(db, refs);

  // 独立佐证 = 不同 session 里的不同 episode。同一 session 的多个 turn 不算独立
  // （审阅指出的问题：同一批数据跑三遍不是三次独立佐证）。
  const distinctSessions = new Set();
  if (episodeIds.length) {
    const marks = episodeIds.map(() => '?').join(',');
    for (const e of db.prepare(
      `SELECT DISTINCT session_id FROM episode WHERE episode_id IN (${marks})`,
    ).all(...episodeIds)) distinctSessions.add(e.session_id);
  }
  const corroborations = distinctSessions.size;

  // 来源可靠性：证据 episode 的 outcome。ok=自己跑通了，fail/unknown=不可靠。
  let reliability = 0.5;
  if (episodeIds.length) {
    const marks = episodeIds.map(() => '?').join(',');
    const outcomes = db.prepare(
      `SELECT outcome, COUNT(*) AS n FROM episode WHERE episode_id IN (${marks}) GROUP BY outcome`,
    ).all(...episodeIds);
    const total = outcomes.reduce((s, o) => s + o.n, 0) || 1;
    const ok = outcomes.find((o) => o.outcome === 'ok')?.n ?? 0;
    reliability = 0.3 + 0.7 * (ok / total);       // 0.3（全不可靠）~ 1.0（都跑通）
  }

  const confidence = Math.max(0, Math.min(1, Number(row.confidence) || 0));
  // 新近度：同主题内比较。跨主题不比——否则"上周的 A 主题"会压过"今天的 B 主题"。
  const ageDays = Math.max(0, (now - (row.updated_at ?? now)) / 86_400_000);
  const recency = Math.exp(-ageDays / 30);       // 30 天半衰

  const parts = {
    corroborations,
    reliability: Number(reliability.toFixed(4)),
    confidence,
    recency: Number(recency.toFixed(4)),
  };
  // 扎根度：佐证数取对数（避免"多引用一次就翻盘"），其余线性。
  //   权重分布：0 佐证 → ~0；1 佐证 → ~0.3；2 佐证 → ~0.5；5+ → ~0.75+
  const weight = (
    Math.log2(1 + corroborations) / Math.log2(6) * 0.5      // 0~0.5
    + reliability * 0.2                                    // 0~0.2
    + confidence * 0.2                                     // 0~0.2
    + recency * 0.1                                        // 0~0.1
  );
  return { weight: Number(weight.toFixed(4)), parts };
}

/** 重算一批认知的扎根度并写回关系表。 */
export function refreshWeights(db, cognitionIds = null) {
  const ids = cognitionIds ?? db.prepare(
    "SELECT id FROM cognition WHERE status = 'active'",
  ).all().map((r) => r.id);
  let updated = 0;
  for (const id of ids) {
    const { weight } = entrenchment(db, id);
    const res = db.prepare(
      'UPDATE cognition_rel SET weight = ? WHERE src_id = ? OR dst_id = ?',
    ).run(weight, id, id);
    updated += res.changes ?? 0;
  }
  return { cognition: ids.length, relations: updated };
}

// ─────────────────────────── session units (docs/08 §2) ───────────────────────────

/**
 * Sessions that still have unlearned work.
 *
 * A session is pending when (a) it has episodes that were never observed, or
 * (b) it grew past its `sessions_learned.learned_until` watermark. Ordering is by
 * most recent activity so a nightly run with a small limit still learns today's
 * work first (backfill passes an explicit `order: 'oldest'` instead).
 */
/**
 * 按机器**配额**取待学习会话（2026-12-09，方案 §5-1 学习调度公平性）。
 *
 * ## 为什么需要它
 *
 * 旧实现 `listPendingSessions` 没有任何机器维度，只按 `ended_at` 排序取前 N。
 * 实测后果（MINGT 试点）：库里积压着 3737 条另一台机器的未观察 episode，
 * 观察器按时间取最老的，**一轮学习预算全被那台老 backlog 吃掉**，
 * 本机新产生的经历一条都没轮到。
 *
 * 多台机器混一个库时，学习预算不能被单机积压长期占据。
 *
 * ## 做法
 *
 * 每个 machine 各取最近 `perMachine` 条（`order` 可切 oldest 做历史回填），
 * 再合并。这样「本机最近的工作」永远有位置，而历史积压只在各自配额内推进。
 */
export function listPendingSessionsPerMachine(db, {
  perMachine = 12,
  order = 'recent',
  minEpisodes = 1,
} = {}) {
  const dir = order === 'oldest' ? 'ASC' : 'DESC';
  // SQLite 3.25+ 窗口函数：按 machine 分区编号，只留每台机的前 perMachine 条。
  return db.prepare(
    `SELECT session_id, project, machine_id, episodes, unobserved,
            first_at, last_at, learned_until
       FROM (
         SELECT e.session_id, e.project, e.machine_id,
                COUNT(*)                        AS episodes,
                SUM(CASE WHEN e.observed_at IS NULL THEN 1 ELSE 0 END) AS unobserved,
                MIN(e.started_at)               AS first_at,
                MAX(e.ended_at)                 AS last_at,
                MAX(sl.learned_until)           AS learned_until,
                ROW_NUMBER() OVER (
                  PARTITION BY e.machine_id
                  ORDER BY MAX(e.ended_at) ${dir}
                ) AS rn
           FROM episode e
           LEFT JOIN sessions_learned sl ON sl.session_id = e.session_id
          WHERE COALESCE(sl.learned_until, 0) < COALESCE(e.ended_at, e.started_at)
          GROUP BY e.session_id, e.project, e.machine_id
         HAVING COUNT(*) >= ?
       )
      WHERE rn <= ?
      ORDER BY last_at ${dir}`,
  ).all(minEpisodes, perMachine);
}

export function listPendingSessions(db, { limit = 8, order = 'recent', minEpisodes = 1 } = {}) {
  const dir = order === 'oldest' ? 'ASC' : 'DESC';
  return db.prepare(
    `SELECT e.session_id, e.project, e.machine_id,
            COUNT(*)                        AS episodes,
            SUM(CASE WHEN e.observed_at IS NULL THEN 1 ELSE 0 END) AS unobserved,
            MIN(e.started_at)               AS first_at,
            MAX(e.ended_at)                 AS last_at,
            MAX(sl.learned_until)           AS learned_until
       FROM episode e
       LEFT JOIN sessions_learned sl ON sl.session_id = e.session_id
      WHERE COALESCE(sl.learned_until, 0) < COALESCE(e.ended_at, e.started_at)
      GROUP BY e.session_id, e.project, e.machine_id
     HAVING COUNT(*) >= ?
      ORDER BY MAX(e.ended_at) ${dir}
      LIMIT ?`,
  ).all(minEpisodes, limit);
}

/** Episodes of one session, oldest first — the unit's raw material. */
export function sessionEpisodes(db, sessionId) {
  return db.prepare(
    'SELECT * FROM episode WHERE session_id = ? ORDER BY started_at ASC, episode_id ASC',
  ).all(sessionId);
}

/** Unobserved episodes of one session (incremental mode). */
export function sessionEpisodesAfter(db, sessionId, after = 0) {
  return db.prepare(
    `SELECT * FROM episode WHERE session_id = ? AND COALESCE(ended_at, started_at) > ?
      ORDER BY started_at ASC, episode_id ASC`,
  ).all(sessionId, after);
}

export function getSessionLearned(db, sessionId) {
  return db.prepare('SELECT * FROM sessions_learned WHERE session_id = ?').get(sessionId) ?? null;
}

export function markSessionLearned(db, {
  session_id, machine_id, project, learned_until, episodes_learned, digest_mode = null,
  notes = null, learn_state = 'understood',
}) {
  db.prepare(
    `INSERT INTO sessions_learned(session_id, machine_id, project, learned_until,
       episodes_learned, learned_at, digest_mode, notes, learn_state)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(session_id) DO UPDATE SET
       learned_until = MAX(sessions_learned.learned_until, excluded.learned_until),
       episodes_learned = sessions_learned.episodes_learned + excluded.episodes_learned,
       learned_at = excluded.learned_at,
       digest_mode = excluded.digest_mode,
       notes = excluded.notes,
       learn_state = excluded.learn_state`,
  ).run(session_id, machine_id, project, learned_until, episodes_learned, Date.now(), digest_mode, notes, learn_state);
}

// ─────────────────────── episode text index (docs/08 §3.1) ───────────────────────

/**

 * Keep the derived episode index in step with the base table.
 *
 * A contentless FTS5 table cannot be updated or deleted row-by-row, so surgery on
 * one episode is not an option: we track how many rows were indexed and rebuild
 * wholesale when the counts diverge. Measured cost on 622 episodes: well under a
 * second, and it runs once per nightly/research process, not per episode.
 */
export function ensureEpisodeIndex(db, { force = false } = {}) {
  const live = db.prepare('SELECT COUNT(*) AS c FROM episode').get().c;
  const indexed = Number(getMeta(db, 'episode_index_rows', '-1'));
  if (!force && indexed === live) return 0;
  const built = rebuildEpisodeIndex(db);
  setMeta(db, 'episode_index_rows', built);
  return built;
}

/** Rebuild the derived episode index from base rows (contentless FTS: drop + recreate). */
export function rebuildEpisodeIndex(db, { batch = 500 } = {}) {
  db.exec('DROP TABLE IF EXISTS episode_fts');
  db.exec(EPISODE_FTS_DDL);
  const rows = db.prepare(
    'SELECT rowid, episode_id, objective, attempts, result, project FROM episode ORDER BY rowid',
  ).all();
  const stmt = db.prepare('INSERT INTO episode_fts(rowid, doc) VALUES(?, ?)');
  let n = 0;
  for (const r of rows) {
    stmt.run(r.rowid, encodeText(r.objective ?? '', r.attempts ?? '', r.result ?? '', r.project ?? ''));
    if (++n % batch === 0) db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }
  return n;
}

/**
 * Search historical episodes. This is the primitive the researcher loop is given
 * (`ep.search`); it deliberately does NOT decide relevance by itself — it returns
 * ranked hits and lets the model interpret them.
 */
export function searchEpisodes(db, query, { limit = 10, project = null } = {}) {
  const expr = encodeQuery(query);
  if (expr === '') return [];
  const rows = db.prepare(
    `SELECT e.episode_id, e.session_id, e.project, e.started_at, e.outcome,
            e.objective, e.result, bm25(episode_fts) AS score
       FROM episode_fts
       JOIN episode e ON e.rowid = episode_fts.rowid
      WHERE episode_fts MATCH ?
        AND (? IS NULL OR e.project = ?)
      ORDER BY score LIMIT ?`,
  ).all(expr, project, project, limit);
  return rows;
}


// ────────────────────────────── research trail (docs/08 §3.4) ──────────────────────────────

export function recordTrail(db, {
  seed_kind = null, seed_ref = null, question = null, round = 0,
  tool = null, args = null, hits = null, note = null, conclusion = null, cognition_id = null,
}) {
  db.prepare(
    `INSERT INTO research_trail(at, seed_kind, seed_ref, question, round, tool, args, hits, note, conclusion, cognition_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(Date.now(), seed_kind, seed_ref, question, round, tool,
    args == null ? null : JSON.stringify(args), hits, note, conclusion, cognition_id);
}

export function listTrail(db, { seedRef = null, limit = 200 } = {}) {
  return seedRef
    ? db.prepare('SELECT * FROM research_trail WHERE seed_ref = ? ORDER BY id ASC LIMIT ?').all(seedRef, limit)
    : db.prepare('SELECT * FROM research_trail ORDER BY id DESC LIMIT ?').all(limit);
}

/** Coverage vs comprehension (review §4): the four learning states, counted. */
export function learnStateCounts(db) {
  return db.prepare(
    'SELECT COALESCE(learn_state, ?) AS state, COUNT(*) AS n, SUM(episodes_learned) AS episodes FROM sessions_learned GROUP BY state',
  ).all('unknown');
}


export function getCognitionById(db, id) {
  return db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
            confidence, revision, counterexamples, retired_reason
       FROM cognition WHERE id = ?`,
  ).get(String(id)) ?? null;
}


/**
 * One-off: infer learn_state for sessions learned before the column existed.
 *
 * Deterministic and conservative: a session is 'understood' only if a stored
 * cognition actually cites one of its turns; 'blocked' if the digest was refused;
 * everything else is 'nothing' (processed, no knowledge extracted). Runs once, then
 * a meta flag stops it.
 */
export function backfillLearnState(db, { force = false } = {}) {
  if (!force && getMeta(db, 'learn_state_backfilled', '0') === '1') return 0;
  const sessions = db.prepare('SELECT session_id, digest_mode FROM sessions_learned WHERE learn_state IS NULL').all();
  const cited = new Set();
  for (const row of db.prepare('SELECT evidence_refs FROM cognition').all()) {
    let refs = [];
    try { refs = JSON.parse(row.evidence_refs ?? '[]'); } catch { refs = []; }
    for (const r of refs) {
      const sid = typeof r === 'string' ? r.split(':')[0] : r?.session_id;
      if (sid) cited.add(sid);
    }
  }
  let n = 0;
  for (const s of sessions) {
    const state = s.digest_mode === 'blocked' ? 'blocked' : (cited.has(s.session_id) ? 'understood' : 'nothing');
    db.prepare('UPDATE sessions_learned SET learn_state = ? WHERE session_id = ?').run(state, s.session_id);
    n += 1;
  }
  setMeta(db, 'learn_state_backfilled', '1');
  return n;
}

// ─────────────────────────── 项目身份与别名（§5-4）───────────────────────────

/**
 * 登记一个项目别名。
 *
 * @param {string} machine_id
 * @param {string} alias - 别名（Agent/事件里写的名字）
 * @param {string} canonical - 规范名（库里 episode.project 用的那个）
 */
export function registerProjectAlias(db, { machine_id, alias, canonical } = {}) {
  const m = String(machine_id ?? '').trim();
  const a = String(alias ?? '').trim();
  const c = String(canonical ?? '').trim();
  if (!m || !a || !c) return { action: 'rejected', reason: 'empty' };
  db.prepare(
    `INSERT INTO project_alias(machine_id, alias, canonical_project, created_at)
     VALUES(?,?,?,?)
     ON CONFLICT(machine_id, alias) DO UPDATE SET canonical_project = excluded.canonical_project`,
  ).run(m, a, c, Date.now());
  return { action: 'upserted', alias: a, canonical: c, machine_id: m };
}

/**
 * 把一个项目名解析成规范名。
 *
 * 查别名表；查不到就**原样返回**（并记录下来，等于"这个别名还没登记"）。
 *
 * ⚠️ **不做字符串包含匹配**（用户审阅 §5-4）：
 * "g1" 与 "g1-textbook" 用包含匹配会互认，但 "g1" 与 "g12" 也会 ——
 * 而它们可能是完全不同的项目。身份必须**显式登记**。
 */
export function resolveProject(db, machine_id, name) {
  const n = String(name ?? '').trim();
  if (!n) return { canonical: '', known: false };
  const row = db.prepare(
    'SELECT canonical_project FROM project_alias WHERE machine_id = ? AND alias = ?',
  ).get(machine_id ?? '', n);
  if (row) return { canonical: row.canonical_project, known: true };
  return { canonical: n, known: false };
}

/** 某台机器上已登记的所有别名（给 report / 排查用）。 */
export function listProjectAliases(db, machine_id = null) {
  return machine_id
    ? db.prepare('SELECT * FROM project_alias WHERE machine_id = ? ORDER BY alias').all(machine_id)
    : db.prepare('SELECT * FROM project_alias ORDER BY machine_id, alias').all();
}

// ───────────────────────────── 认知线索（方案 §5-2）─────────────────────────────

/**
 * 认知线索的状态机。
 *
 * `pending`   —— 新线索，等研究材料
 * `merged`    —— 已被某条认知吸收
 * `deferred`  —— 明确暂缓（材料没到，不是丢弃）
 * `promoted`  —— 已升级为研究种子
 */
export const NOTE_STATUSES = new Set(['pending', 'merged', 'deferred', 'promoted']);

/** 线索 id：前缀 `note_`，内容哈希（同一问题+同一简述 → 同一 id ⇒ 天然去重）。 */
export function noteId({ machine_id = '', project = '', question = '', content = '' }) {
  const h = createHash('sha1')
    .update(`${machine_id}|${project ?? ''}|${question.replace(/\s+/g, ' ').trim()}|${content.replace(/\s+/g, ' ').trim()}`)
    .digest('hex')
    .slice(0, 12);
  return `note_${h}`;
}

/**
 * 写入一条认知线索。
 *
 * 幂等：同一 (machine, project, question, content) 再写一次 → **强化**（count+1、
 * updated_at 刷新），不产生第二行。这很重要，因为 Agent 很可能在同一个问题上
 * 反复形成同一个联想——那不是两条线索，是一条。
 *
 * @returns {{action:'inserted'|'reinforced'|'merged'|'deferred', id:string, count?:number}}
 */
export function insertNote(db, rec) {
  const question = String(rec.question ?? '').replace(/\s+/g, ' ').trim();
  const content = String(rec.content ?? '').replace(/\s+/g, ' ').trim();
  if (!question) throw new Error('note 需要 question');
  if (!content) throw new Error('note 需要 content');

  const status = NOTE_STATUSES.has(rec.status) ? rec.status : 'pending';
  const id = rec.id ?? noteId({
    machine_id: rec.machine_id ?? '', project: rec.project ?? '', question, content,
  });
  const related = Array.isArray(rec.related_refs) ? rec.related_refs : [];
  const now = Date.now();

  const existing = db.prepare('SELECT id, status, count, related_refs FROM cognition_note WHERE id = ?').get(id);
  if (existing) {
    // 已合并/已升级的线索不再被重复写回到 pending——
    // 那会把"已经处理过的材料"重新塞回研究队列。
    if (existing.status === 'merged' || existing.status === 'promoted') {
      return { action: existing.status, id };
    }
    // 相关引用取**并集**，不是覆盖：第二次提到同一个联想时可能只带了一个新的
    // 相关 id，覆盖会把之前那条关联抹掉（关联是线索最有价值的部分）。
    let prevRefs = [];
    try { prevRefs = JSON.parse(existing.related_refs ?? '[]'); } catch { prevRefs = []; }
    const merged = [...new Set([...prevRefs, ...related])];
    if (existing.status === 'deferred' && status === 'pending') {
      // 暂缓的线索被重新提出 ⇒ 复活（材料可能又出现了）。
      db.prepare(
        `UPDATE cognition_note SET status = 'pending', updated_at = ?, count = count + 1,
           related_refs = ? WHERE id = ?`,
      ).run(now, JSON.stringify(merged), id);
      return { action: 'inserted', id, count: (existing.count ?? 1) + 1 };
    }
    db.prepare(
      `UPDATE cognition_note SET updated_at = ?, count = count + 1, related_refs = ? WHERE id = ?`,
    ).run(now, JSON.stringify(merged), id);
    return { action: 'reinforced', id, count: (existing.count ?? 1) + 1 };
  }

  db.prepare(
    `INSERT INTO cognition_note(id, machine_id, project, task_ref, question, content,
       related_refs, status, merged_into, created_at, updated_at, seeded_at, deferred_at, count)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
  ).run(
    id,
    rec.machine_id ?? '',
    rec.project ?? null,
    rec.task_ref ?? null,
    question,
    content,
    JSON.stringify(related),
    status,
    rec.merged_into ?? null,
    now, now,
    status === 'promoted' ? now : null,
    status === 'deferred' ? now : null,
  );
  return { action: 'inserted', id, count: 1 };
}

/** 取一条线索（related_refs 已解析成数组）。 */
export function getNote(db, id) {
  const row = db.prepare('SELECT * FROM cognition_note WHERE id = ?').get(String(id ?? ''));
  if (!row) return null;
  let refs = [];
  try { refs = JSON.parse(row.related_refs ?? '[]'); } catch { refs = []; }
  return { ...row, related_refs: refs };
}

/**
 * 列线索。
 *
 * 默认只给 `pending`——**已合并/已升级/已暂缓的线索不是研究材料**，
 * 每晚重复读它们就是把同一批东西再想一遍。
 *
 * 作用域过滤沿用 cognition 的规则：user 级线索（machine_id 为空）全局可见，
 * machine 级只在本机可见，project 级要求同机同项目。
 *
 * `machines` 是**多机**形态：夜间学习一次会覆盖多台机器的 episode，
 * 此时按 machine_id 逐个过滤会让线索一条都看不见（machine_id=null 时
 * 所有 machine 级线索都不可见）。传 `machines: [...]` 表示
 * "这几台机器的线索都算数"，`null` 表示不按机器过滤。
 */
export function listNotes(db, {
  limit = 20, statuses = ['pending'], machine_id = null, project = null, machines = null,
} = {}) {
  const st = (statuses ?? []).filter((s) => NOTE_STATUSES.has(s));
  if (st.length === 0) return [];
  const rows = db.prepare(
    `SELECT * FROM cognition_note
      WHERE status IN (${st.map(() => '?').join(',')})
      ORDER BY created_at DESC LIMIT ?`,
  ).all(...st, limit * 4);
  const visible = rows.filter((r) => {
    if (machines) {
      // user 级（machine_id 为空）全局可见；machine 级要在列表里。
      if (!r.machine_id) return true;
      if (!machines.includes(r.machine_id)) return false;
      // project 级还要同项目——但夜间是多项目的，只在明确给了 project 时才卡。
      return !project || r.project === null || r.project === '*' || r.project === project;
    }
    return noteScopeVisible(r, { machine_id, project });
  });
  return visible.slice(0, limit).map((r) => {
    let refs = [];
    try { refs = JSON.parse(r.related_refs ?? '[]'); } catch { refs = []; }
    return { ...r, related_refs: refs };
  });
}

/** 线索的作用域可见性（与 cognition 的 scopeVisible 同构）。 */
export function noteScopeVisible(row, { machine_id = null, project = null } = {}) {
  // machine_id 为空 = user 级（全局可见）。
  if (!row.machine_id) return true;
  if (row.machine_id !== machine_id) return false;
  if (row.project === null || row.project === '*') return true;
  return row.project === project;
}

/**
 * 改线索状态。
 *
 * 只允许**向前**的状态迁移（pending → merged/deferred/promoted），
 * 以及 deferred → pending 的复活。merged → pending 是**不允许**的：
 * 已经吸收进一条认知的线索如果被复活，会重新进入研究队列，造成循环。
 *
 * ## deferred 的三种原因（用户 2026-12-10 评审 P1 第 3 条）
 *
 * "研究没出结论"其实是三件不同的事，必须分开：
 *
 * | defer_reason | 含义 | 该不该再试 |
 * |---|---|---|
 * | `no_conclusion` | 研究正常跑完，但没找到答案 | 也许（材料到了就能查清） |
 * | `budget_exhausted` | 预算/轮数用完了，没来得及查 | **该**（换个预算再来） |
 * | `provider_failed` | 模型服务故障 | **该**（下次还会遇到） |
 *
 * 混在一起的后果：provider 故障导致的暂缓看起来像"这条线索没价值"，
 * 于是永远不会被重试 —— 但它本来只是**没查成**。
 */
export function updateNoteStatus(db, id, status, { merged_into = null, defer_reason = null } = {}) {
  if (!NOTE_STATUSES.has(status)) throw new Error(`未知 note status: ${status}`);
  const row = db.prepare('SELECT * FROM cognition_note WHERE id = ?').get(String(id ?? ''));
  if (!row) return { action: 'not_found', id };
  if (row.status === 'merged' && status !== 'merged') {
    return { action: 'refused', id, reason: 'merged_is_final' };
  }
  if (row.status === 'promoted' && status === 'pending') {
    return { action: 'refused', id, reason: 'promoted_is_final' };
  }
  const now = Date.now();
  db.prepare(
    `UPDATE cognition_note SET status = ?, merged_into = ?, updated_at = ?,
       deferred_at = ?, seeded_at = ?, defer_reason = ? WHERE id = ?`,
  ).run(
    status,
    status === 'merged' ? (merged_into ?? row.merged_into ?? null) : null,
    now,
    status === 'deferred' ? now : null,
    status === 'promoted' ? now : null,
    status === 'deferred' ? (defer_reason ?? row.defer_reason ?? null) : null,
    id,
  );
  return { action: 'updated', id, status, defer_reason: defer_reason ?? null };
}

/**
 * 找出**值得再试**的暂缓线索。
 *
 * 用户 2026-12-10 评审 P1 第 3 条："让暂缓线索参与后续相关材料的检索，
 * 而不是按时间强制复活。出现新证据、相关问题或新的反思机会时，
 * 由模型判断是否值得继续。"
 *
 * ⇒ **不按时间复活**。这里只按**原因**给出候选：
 *
 *   - `provider_failed` / `budget_exhausted` ⇒ 失败导致的暂缓，
 *     **本来就没查成**，应该重试（但仍要等有新材料，否则是空转）。
 *   - `no_conclusion` ⇒ 真的查过但没答案 ⇒ 除非有新材料，否则不重试。
 *
 * "有新材料"的判据：`related_refs` 指向的经历里，**出现了暂缓之后的新经历**。
 * 那是确定性的、可复算的。
 *
 * @param {object} db
 * @param {object} [opts]
 * @param {number} [opts.since] - 只看这个时间之后的新经历（默认：暂缓时间）
 * @param {number} [opts.limit]
 * @returns {Array<object>} 候选线索
 */
export function listRetryableNotes(db, { since = 0, limit = 20 } = {}) {
  const rows = db.prepare(
    `SELECT * FROM cognition_note
      WHERE status = 'deferred'
      ORDER BY deferred_at ASC LIMIT ?`,
  ).all(limit * 4);
  const out = [];
  for (const row of rows) {
    // 失败导致的暂缓：本来就没查成 → 优先级最高。
    const retryable = row.defer_reason === 'provider_failed'
      || row.defer_reason === 'budget_exhausted';
    let refs = [];
    try { refs = JSON.parse(row.related_refs ?? '[]'); } catch { refs = []; }
    const sessions = [...new Set(refs.map((r) => String(r).split(':')[0].split('#')[0]).filter(Boolean))];
    // 有没有**暂缓之后**的新经历？
    let newMaterial = 0;
    if (sessions.length) {
      const placeholders = sessions.map(() => '?').join(',');
      newMaterial = db.prepare(
        `SELECT COUNT(*) AS n FROM episode
          WHERE session_id IN (${placeholders}) AND started_at > ?`,
      ).get(...sessions, row.deferred_at ?? row.updated_at ?? 0).n;
    }
    if (retryable || newMaterial > 0) {
      out.push({
        ...row,
        related_refs: refs,
        retry_reason: retryable ? `deferred_reason:${row.defer_reason}` : 'new_material',
        new_material: newMaterial,
      });
    }
    if (out.length >= limit) break;
  }
  return out;
}

/** 线索计数（按状态），供 report / nightly 观测。 */
export function noteCounts(db) {
  return db.prepare('SELECT status, COUNT(*) AS n FROM cognition_note GROUP BY status').all();
}
