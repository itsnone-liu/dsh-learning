# Phase 0 · 最小实现设计（Phase 1 施工蓝本）

目标：用**最小代码量**跑通"低频批处理学习闭环"，全程影子模式，不改生产桥、不改 DSH 源码、不引入向量数据库/GPU/Redis/多 agent 编排平台。

---

## 1. 形态选择：一个仓库 + 一个 profile + 一条 cron

```text
dsh-learning/                      # 新仓库，独立于 stock-selector-v2
  collector/      # 增量读取 sessionQuery / 日志 → 归一化 episode（无 LLM）
  store/          # SQLite schema + 迁移 + bigram FTS + 证据引用
  recall/         # 候选召回（词面 + 本地 embedding 融合）
  learner/        # 提示词与解析（observer / associator / reflector / curator）
  plugin/         # dsh-learning 插件：只注册工具，无定时器
  profile/        # learning-dream profile 与 cordis.patch.yml
  experiments/    # Phase 2 回放实验
  docs/           # 本目录
```

**进程模型（关键决策）**：学习作业 = **短生命周期 headless 会话**

```
04:40 (cron, flock -n)
  └─ dsh --profile learning-dream "<phase-1 nightly prompt>"
        ├─ 挂 @deepseek-ai/dsh-base（自带 agent loop / tools / llm）
        ├─ 挂 session-query-sqlite（path=~/.dsh-learning/session-index-YYYY.db，openAt=startup）
        ├─ 挂 dsh-learning 插件（只注册工具：learning_collect / search_experiences /
        │                          read_episode / compare_experiences / propose_learning）
        └─ 跑完退出 → 独立 session 日志，可审计、可回放、可限制预算
```

好处（全部对应方案条款）：
- "独立学习 session、独立上下文、独立日志"（§3.2）→ headless 会话天然满足；
- "不依赖工作 agent 自觉调用记忆工具"（§1）→ 学习由外部触发，不靠 agent 主动性；
- "插件内无定时器"（03 文档 C4）→ 调度在 cron；
- 复用 DSH 自己的 agent loop / 工具生态 / LLM 通道，**不写第二套编排**（§4"不必实现为多个独立 agent 或微服务"）。

时间选择：`04:40`，让开已有的 `04:17` 归档作业（避免读文件时被移走）和 21:00/21:47 的行情作业。

---

## 2. 数据模型（SQLite，`node:sqlite`）

```sql
-- ① 经历池（方案 §5.2 字段 + machine 维度 + 增量游标）
CREATE TABLE episode (
  episode_id     TEXT PRIMARY KEY,      -- <session_id>#<turn-range>
  session_id     TEXT NOT NULL,
  machine_id     TEXT NOT NULL,         -- 新维度，hostname+machine-id 派生
  project        TEXT NOT NULL,         -- session 创建 cwd 的 basename（与 evolve 对齐）
  started_at     INTEGER NOT NULL,
  ended_at       INTEGER,
  objective      TEXT,                  -- 用户原始表述（截断 400 字）
  attempts       TEXT,                  -- JSON: [{step, tool, arg_digest, outcome}]
  result         TEXT,                  -- 最终结果/产出（截断 600 字）
  outcome        TEXT,                  -- ok | failed | unknown（不猜）
  evidence_refs  TEXT NOT NULL,         -- JSON: [{sessionId, seq}] 必填
  memory_ids     TEXT,                  -- JSON: 关联的 cognition id
  raw_bytes      INTEGER,                -- 原始日志体量（成本核算）
  UNIQUE(session_id, started_at)
);

-- ② 认知条目（方案 §5.6 字段 + 反例 + 版本链）
CREATE TABLE cognition (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,         -- env_fact | procedure | preference | lesson | hypothesis
  scope          TEXT NOT NULL,         -- machine | project | user
  machine_id     TEXT,                  -- scope=machine/project 时必填
  project        TEXT,
  content        TEXT NOT NULL,         -- ≤1200 字
  evidence_refs  TEXT NOT NULL,         -- 必填，无证据不得 active
  counterexamples TEXT,                 -- JSON: 反例 episode_id
  related        TEXT,                  -- JSON: 关联 id
  supersedes     TEXT,                  -- 被取代的 id（保留旧行，不删）
  status         TEXT NOT NULL,         -- candidate | active | superseded | retired
  revision       INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER, updated_at INTEGER
);

-- ③ 派生 bigram 索引（解决 CJK，照抄 evolve fts.js 编码）
CREATE VIRTUAL TABLE cognition_fts USING fts5(doc, content='cognition', content_rowid='rowid');
-- 写入时把 tokenizeBigram() 后的 ASCII 编码串塞进 doc，检索同样编码

-- ④ 五环节遥测（方案 §5.8，Phase 1 就要有）
CREATE TABLE stage_event (
  id INTEGER PRIMARY KEY, episode_id TEXT, cognition_id TEXT,
  stage TEXT NOT NULL,                  -- extracted | saved | recalled | adopted | improved
  signal TEXT,                          -- 具体信号名（如 repeat_failed_cmd / user_correction）
  value  REAL, at INTEGER
);

-- ⑤ 检查点（幂等 + 断点续跑）
CREATE TABLE checkpoint (machine_id TEXT, project TEXT, last_session TEXT,
                         last_seq INTEGER, last_time INTEGER, PRIMARY KEY(machine_id, project));
```

**为什么必须加 `machine_id`**：方案 §5.6 明确要求"环境事实须限定机器和项目"。现有 evolve 无此维度（05 文档 F3），跨机必然串味。

---

## 3. Collector：增量 + 有界 + 脱敏（无 LLM）

优先级顺序（**先官方 API，再兜底**）：

1. **`ctx.sessionQuery`（首选）**：`filterSessions([{kind:'created-at', from: checkpoint}])` → `listEvents(id, [{kind:'type', values:['tool/call','tool/result','user/message','turn/end','working-directory/change']}])` → 需要正文时 `readEvent({...})`。官方保证增量对账（只读新增/变更）、有界窗口、可回放校验。
2. **兜底 `zstd` CLI**：`spawn('zstdcat', [path])` 流式解析（已装）。**不要**用 `z.decompress()` / python `ZstdDecompressor().decompress()`——只解第一帧（03 文档 §5.1 实测）。
3. **最后手段 frame split**：按 `28 B5 2F FD` 切帧再逐帧解（实测 236 帧 / 5.4MB 成功），但 magic 可能出现在数据内，属脆弱路径，只作应急。

归一化规则（把 5.4MB 级日志压到 1 个 episode ≤ 8KB）：
- `user/message`：原文保留（≤400 字/条，超出截断并标记）。
- `tool/call`：`name` + **参数摘要**（命令前 200 字；文件路径全留——路径是"环境事实"的主要证据）。
- `tool/result`：**只保留 3 个信号**：`isError`、输出首 200 + 尾 300 字、`meta.cwd`。大输出不复制（日志里有原文，用 `evidence_refs` 指回去）。
- 失败信号：`isError=true`、`agent/error`、`approval/decided=deny`、连续相同调用（已有平台级"重复相同工具调用"提示事件可作信号）。
- 脱敏：复用 `dsh-evolve/lib/secret-scan.js` 的正则集合；命中即替换为 `[REDACTED]`，**命中数记入 stage_event**。

预算闸门（每轮）：最多 40 个新 session 或 40MB 原始日志（先到者停），超出写 checkpoint 明晚继续。

---

## 4. Observer（Flash 级，每天 1 次批量）

输入（≤6,000 字符）：episode 摘要 + 召回的前 5 条已有 cognition（含其 `counterexamples`）。
输出（严格 JSON 行，代码解析，模型不写库）：

```
CAND | <kind> | <scope machine|project|user> | <confidence 0.0-1.0> | <content ≤400字> | <evidence session:seq,session:seq>
```

提示词骨架（融合 ReMe `extract` 的 bucket 判据 + Hermes 的"一事实一库"路由 + Letta 的"只从语料学"）：

1. 先判断这段经历是否提供了**可能改变未来行为**的信息；没有就输出 `NONE`。**不为生成记忆而生成记忆。**
2. 三类分桶（ReMe 判据）：`procedure`（怎么做）/ `personal`（人、团队、项目的专属约定与偏好）/ `env_fact`（环境、路径、服务、凭据位置等**可验证事实**）。
3. 环境事实必须写成"**机器/项目限定 + 可执行判据**"，例如「本机 X 上的课件工程在 `~/project/workspace/<name>`，不在默认 cwd；下次先 `ls ~/project/workspace`」——**不许**写"要理解项目结构"这类空话（方案 §5.5 明确反对空泛正确）。
4. **每条必须带 evidence（session:seq）**；写不出证据的，标 `confidence<0.5` 并归为 `hypothesis`。
5. 区分事实 / 推断 / 待验证假设（方案 §5.3 明文要求）。
6. 只从给定 episode 与给定语料学，**不得去文件系统搜索**（Letta dream-prompt 的防越界条款）。

---

## 5. Associator（先确定性、后 LLM）

两级：
1. **候选生成（零 LLM）**：bigram 词面（自有索引）+ 本地 embedding（`fastembed BAAI/bge-small-zh-v1.5`，实测 0.013s/条、512 维、零 API 成本）余弦，两路各取 top-10 → 合并去重。
2. **LLM 判定共同结构**：只把 20 条候选的"摘要 + 结构描述"给 Flash，问"它们是否共享同一个可迁移的假设/因果结构？"。**不得**把候选写成固定分类或触发规则（方案 §5.4 红线）。

**反相似性偏差**：每轮预算的 10% 用于**随机抽历史 episode**（不受检索约束），否则系统只会发现"与已有记忆相似的东西"（方案 §5.4 原文要求"周期性历史样本探索"）。

---

## 6. Reflector（每周 1 次，高能力模型，工具化）

方式：headless 会话里挂只读工具（方案 §5.5 的拟定接口，映射到真实能力）：

| 方案拟定接口 | 真实实现 |
|---|---|
| `search_experiences` | SQL 查询 `episode`（FTS + 时间/项目/机器过滤） |
| `read_trace` | `ctx.sessionQuery.readEvent` / `readSession`（只读，有界窗口） |
| `search_memory` | 读 evolve 存储（**只读**，用于查重与冲突检测） |
| `search_skills` | 读 `~/.dsh/skills` 目录与 evolve 技能索引 |
| `read_evidence` | 按 `evidence_refs` 回到原始 seq |
| `compare_experiences` | 两次 episode 的结构化 diff（同工具序列 / 同失败指纹） |
| `propose_learning` | 写 `cognition(status='candidate')` + `stage_event(extracted)` |

模型可自主决定：不更新 / 新增 / 合并 / 拆分 / 替代 / 修正（方案 §5.5）。**写入走"增量操作协议"**（照抄 Hindsight `delta_ops`）：
- 按 `id` 寻址，不按序号；
- 双层校验：shape（schema 不符整条拒绝并回问）+ reference（id 不存在则丢弃该 op，其余照常）；
- **未被任何 op 提及的条目原样透传** → 从结构上消灭改写漂移；
- 零 op = 恒等。

---

## 7. Curator：确定性闸门（不是再问一次模型）

| 条目类型 | 默认状态 | 升 active 的条件 |
|---|---|---|
| `env_fact`（含路径/服务/端口） | candidate | 有 ≥1 条证据 **且** 被独立验证过（例如后续 episode 里该路径确实存在/命令确实成功） |
| `procedure` | candidate | 有 ≥2 条成功证据 且 无反例 |
| `preference`（用户偏好） | candidate | 用户原话锚定（照抄 evolve 的"用户锚定"信号，但**不再**把这条当作唯一入口） |
| `hypothesis` | candidate | 永不自动升；需 Phase 2 实验证据 |

- 硬上限：`active` 条目 ≤ 300 条、总字符 ≤ 120,000（新知识进来必须挤掉旧知识——对应 05 文档 F4）。
- 淘汰：连续 30 天未被召回 且 `importance<2` → `retired`（保留行，可回滚）；有反例 → `superseded`。
- **每条都保留 revision 历史**（方案 §5.6"更新保留版本与回滚记录"）。

---

## 8. Recall：Phase 1 只做影子，不注入

- Phase 1：**不注入主 agent**。每轮生成"如果注入会选哪 3 条 + 会花多少字符"的影子日志，与真实发生的探索行为对照。
- Phase 2 才启用真实注入，走 `agent/pre-step`，硬约束：
  - 总预算 **≤1,000 字符**（方案 §5.7 的 500–1500 token 按字符折算，起步取低值）；
  - `scope=machine` 记录**只在同一 machine_id 下可见**（硬过滤，无例外）；
  - 与 evolve 去重：同内容不重复注入（比对 evolve 的 `tier1Snapshot` 与本表）；
  - 注入必须带 `source: { kind:'plugin:dsh-learning', form:'notice', summary }`（03 文档 C1）。

---

## 9. Evaluator：五环节埋点（Phase 1 就要有，否则 Phase 2 无从比较）

| 环节 | 埋点 | 数据来源 |
|---|---|---|
| 已提取 | 每轮 candidate 数 / `NONE` 数 | observer 输出 |
| 已保存 | candidate 落库数、被闸门拒绝数 | curator |
| 已召回 | 影子 top-3 命中率（人工抽检 20 条/周） | recall 影子日志 |
| 实际采用 | 注入后该条被引用/未再重复探索 | 下一轮 episode 行为对比 |
| 结果改善 | **重复无效探索率**：同一 `(machine, project, 失败命令指纹)` 在 7 天内重复出现次数 | episode.attempts |

必须同时报告：样本量、失败案例、错误注入率、token 成本（方案 §8 末段要求）。**不能只报成功例子。**

---

## 10. 预算与成本（可预测、可暂停）

| 项 | 初值 | 依据 |
|---|---|---|
| 每日读取 | ≤40 session / ≤40MB 原始 | 实测单 session 0.02–5.6MB |
| 每日 LLM | ≤20 次 Flash 调用，每次 ≤6K 字符输入 / ≤600 token 输出 | 一次/ episode |
| 每周反思 | 1 次高能力模型，≤8 次工具调用 | 方案 §3.1 每周深度窗口 |
| 存储 | SQLite ≤200MB | episode 只存摘要 + 指针 |
| 单实例 | `flock -n /tmp/dsh-learning.lock` | 与既有 cron 惯例一致 |
| 暂停 | `touch ~/.dsh-learning/PAUSE` → 作业秒退 | 方案"可暂停"要求 |

---

## 11. 里程碑（Phase 1，按周）

| 步骤 | 交付 | 验收 |
|---|---|---|
| P1-1 | collector + store + 增量检查点 | 跑 3 天，episode 数 = 新 session 数，重跑 0 重复（幂等） |
| P1-2 | observer（Flash）+ 候选落库 | 每轮 `NONE` 比例可观测；人抽检 20 条，明显错误 ≤2 条 |
| P1-3 | associator（词面 + embedding） | 能在真实历史里找出 ≥3 组"结构相似但措辞不同"的 episode |
| P1-4 | recall 影子 + Evaluator 埋点 | 输出"重复无效探索"基线数字（这是 Phase 2 的对照基准） |
| P1-5 | 每周 reflector + curator 闸门 | 认知条目 revision 可回滚；active 不超预算 |

---

## 12. Phase 1 明确不做（防止失控）

- 不做注入（影子期）；不做技能自动生成；不做跨机同步。
- 不做知识图谱/认知树（方案 §8 明确"若事实学习不能稳定改善行为，先修基础闭环"）。
- 不做盘中实时观察；不做会话结束即时学习。
- 不让学习 agent 改任何生产代码/权限/召回策略（方案 §6 Phase 5 红线）。
- 不硬编码任何具体案例（103 只是示例，已确认非本机项目）。

---

## 13. 与方案的偏差（需用户裁定）

| 方案原文 | 本设计 | 理由 |
|---|---|---|
| §5.7 "总注入预算 500–1500 token" | 起步取 **≤1,000 字符**（≈500 token），影子期后再上调 | 现有 evolve 已占 2200 字符 Tier-1 + 1200 字符召回；再叠加会挤压工作上下文 |
| §5.2 "初版 SQLite + FTS5，可选 embedding" | embedding **从 Phase 1 就上**（本地 fastembed） | 实测零成本零延迟；且缺失 embedding 正是 F5 召回故障的根因 |
| §6 Phase 1 "先影子模式生成候选" | 一致，但额外要求"影子期必须产出重复探索基线数字" | 否则 Phase 2 无法证明改善（方案 §8 的核心判据） |
| §3.1 "每日一次离线学习" | 一致；额外要求 cron 时间避开 04:17 归档与 21:00 行情 | 实测本机调度冲突面 |