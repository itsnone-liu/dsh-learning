# Phase 0 · 复用清单（本地 + 开源）

判据：**能直接复用的代码 > 能照抄的提示词/协议 > 只能借鉴的设计**。许可证全部核实到 LICENSE 原文。
"核实"= 我本人 curl/读文件确认；"转引"= 来自委托审计且附 URL，本人未逐字复核。

---

## 1. 本地已有资产（优先级最高：零许可风险、零新增依赖）

| 资产 | 位置 | 复用方式 | 价值 |
|---|---|---|---|
| **`ctx.sessionQuery`** | `@deepseek-ai/dsh-session-query` + `-sqlite`（已装 0.2.1-rc.3） | **直接用**：`listSessions/filterSessions/filterEvents/readEvent/searchEvents/traceSession`，增量对账、有界读取、跨进程安全（单进程独占索引） | ★★★★★ Collector 与 Associator 候选召回的基础，省掉自研日志解析 |
| **`node:sqlite` + FTS5** | Node v22.22.1 内置 | 直接建 Experience Store（实测 `CREATE VIRTUAL TABLE ... USING fts5` 通过，理论稳定） | ★★★★ 零依赖 SQLite，方案 §5.2 的"初版 SQLite + FTS5"直接落地 |
| **evolve `fts.js` / `search.js` 的 CJK bigram 编码** | `dsh-evolve/lib/fts.js:36-60`、`search.js` | **照抄**：`tokenizeBigram` + `encodeToken`（非 ASCII token → `z<hex>`）喂给 unicode61，解决中文 2 字查询命中问题 | ★★★★★ 官方 sessionQuery 的中文检索就缺这一块（见 03 文档） |
| **evolve `llm-refine.js` 的辅助调用范式** | `resolveRefineModel()` + `ctx.llm.stream()` | **照抄**：隔离 LLM 调用（不碰主对话 prompt cache）、provider/model 可钉、失败不抛 | ★★★★ 离线反思作业的唯一安全调用方式 |
| **evolve `review.js` 的评审骨架** | collector + 单次调用 + 宽松解析 + 确定性写入（模型永不直接写） | **照抄骨架，换掉输入与提示词** | ★★★★ "模型只产出候选文本、代码负责写"的架构已被验证 |
| **evolve 分层审批闸门思想** | `adjudicator.js`：reversible/conflict/near-dup 等**模型不可伪造**的信号决定 auto vs pending | **照抄**：学习产物默认 pending（影子模式） | ★★★★ 方案 §5.6"未验证推断保留为候选"的落地机制 |
| **agent-fabric 中央记忆** | `/root/dsh-ws/agent-fabric/fabric/central/memory.py` | **借鉴并复用其已在跑的能力**：① `BUDGET = {identity:200, task:400, project:800, experience:600, skill:600}` 分层字符预算；② `dream()` 零 LLM 确定性整理（限额 + 高相似合并 + 零命中降权）；③ `hits` 计数 → 未被检索的条目降权 | ★★★★ 直接回答方案 §5.7"初始总注入预算 500–1500 token"与 §5.6"过时信息可被替代" |
| **fastembed 本地嵌入** | `BAAI/bge-small-zh-v1.5`，已在 agent-fabric venv 里跑 | 实测：加载 0.54s、单条 embed 0.013s、512 维、**零 API 费用、无 GPU** | ★★★★ 补上 evolve 唯一的"无 embedding"缺口；中文本土模型，正好对上本场景 |

### 1.1 可直接复用 vs 不可复用（本地部分）

- **可直接复用**：sessionQuery、node:sqlite、fastembed、evolve 的 bigram/编码与 llm 调用范式、agent-fabric 的预算与 dream 逻辑。
- **不可直接复用**：evolve 的记忆存储本身（单文件 JSON + 400 条上限 + 无 machine 维度 + 无证据引用，是本次要绕开的东西）；evolve 的评审提示词（"用户锚定"规则正是 F2 故障源）。

---

## 2. 外部开源项目（9 个，全部真实存在）

### 2.1 总表

| 项目 | 存在 | 最近活动 | License（核实） | 技术栈 | 接入成本 | 结论 |
|---|---|---|---|---|---|---|
| ReMe | ✅ | push 2026-12-03 | **Apache-2.0**（核实） | Python + Markdown 文件态；**有官方 DSH 插件** | 低 | **P0 审计对象**（不是直接装，见 03） |
| Hermes Agent | ✅ | push 2026-12-03 | **MIT**（核实） | Python + SQLite FTS5 | 借鉴低 / 整体极高 | P1 取提示词 |
| Letta Code | ✅ | push 2026-12-03 | **Apache-2.0**（核实） | **TypeScript/Node**（同栈） | 中–高 | P3 取进程模型 |
| Hindsight | ✅（301→`hindsightai/hindsight`） | — | **MIT**（核实 LICENSE 原文） | Python + PG/pgvector + reranker | 高 | P3 只取 delta 协议 |
| ExpeL | ✅ | 最后 commit 2024-12（停更） | **Apache-2.0**（核实） | Python 3.9 + LangChain | 提示词低 / 跑通高 | P1 取规则 diff |
| ACE | ✅（码 `ace-agent/ace`） | push 2026-08-24 | **Apache-2.0**（核实 LICENSE.txt） | Python + faiss-cpu | 中 | P2 取条目表示 |
| AWM | ✅（码 `zorazrw/agent-workflow-memory`） | 实质停更 | **Apache-2.0**（核实） | Python + WebArena/Mind2Web | 算法低 / 跑通高 | P4 不采纳 |
| A-MEM | ✅ | — | **MIT**（核实） | Python + ChromaDB | 中–高 | P4 只取"只改元数据不改正文" |
| HoMe | ✅（ReMe `plugins/home`） | 论文 2026-11-25 | **Apache-2.0**（转引） | Python + Docker + Bubblewrap + cgroup v2 | 高 | P4 不同层问题 |

全部许可证均为宽松型（MIT / Apache-2.0），**无 copyleft**，可闭源商用；Apache-2.0 需保留 NOTICE/版权与修改声明。

### 2.2 逐项：复用什么、放弃什么

**ReMe（Apache-2.0）**
- 复用（若最终采纳）：官方 DSH 插件 `@agentscope-ai/reme-dsh-plugin@0.1.3`（npm 核实），TS 写法与我们同栈；架构 = 注入"使用指南"（不是全量记忆）+ 只读 `reme_search` 工具 + 轮末 `auto_memory` + 定时 `auto_dream`。
- 复用（无论采纳与否都值得抄）：`integrations/dsh/src/{runtime,guidance,tools,outbox,scheduling}.ts` —— 五文件就是"指南注入 / 只读检索 / 异步提交 / 本地重试队列 / 定时整理"的最小骨架（转引）。
- 复用（提示词）：`dream/extract.yaml`（bucket 三分类 procedure/personal/wiki + "不写 summary、只写可复用抽象" + "弱候选不要发射"）、`integrate.yaml`（转引，未逐字复核）。
- 放弃：Studio 前端、Python 组件装配体系、`plugins/home`（HoMe）。

**Hermes Agent（MIT）**
- 复用：`background_review.py` 的三段提示词 + `_MEMORY_ROUTING_BLOCK`（"一个事实只进一个库，别双写"）；`MEMORY.md`/`USER.md` 双库、**超限报错不静默截断**的硬上限策略（转引）。
- 放弃：整体运行时（Python 单体 harness）；它没有离线批量学习（"`/insights` 是 token 成本统计，不是学习"）。

**Letta Code（Apache-2.0，TS 同栈）**
- 复用（三个可直接落地的形态）：① `reflection.md` 反思子代理**最小权限**（只给 `Bash, Edit`，"You are NOT the primary agent"）；② 触发条件枚举 `off | step-count | compaction-event`；③ `letta dream <dir>`：**短生命周期独立作业** + `--budget-usd` 预算闸门。
- 复用（工程约束）：**用 git commit 当记忆写入的事务边界**。
- 放弃：MemFS 全量 git 跟踪、app-server、Cloud dreaming。

**Hindsight（MIT）**
- 复用：`delta_ops.py` 的**增量操作协议**——按 id 寻址、shape + reference 双层校验、"未被任何 op 提及的 section/block 原样透传，因此 prose drift 结构上不可能"（转引，含源码注释原文）。
- 复用：observation 的 `proof_count` / `source_memory_ids` / `history` 证据溯源 schema（留给 Phase 2）。
- 放弃：PostgreSQL/pgvector/cross-encoder（与单机 SQLite 目标冲突）。

**ExpeL（Apache-2.0）**
- 复用（最高性价比）：`prompts/templates/human.py` —— **AGREE / REMOVE / EDIT / ADD** 四操作集 + `CRITIQUE_SUMMARY_SUFFIX`（"先 REMOVE，除非新规则非常不同且有洞见否则别 ADD"）+ 推理期 `RULE_TEMPLATE`。纯字符串，改成 TS 模板即可（转引）。
- 放弃：LangChain 3.9 老栈 + ALFWorld/WebShop 环境（只为复现论文数字）。

**ACE（Apache-2.0）**
- 复用：playbook 条目表示 **`[id] helpful=X harmful=Y :: content`** + 由 tags 驱动的计数更新 + Curator 每 N 步节流去重（转引）。这是"可累积、可打分、可衰减"经验条目的最小表示，纯文本一列即可落 SQLite。
- 放弃：faiss/sentence-transformers 依赖与评测管线。

**AWM / A-MEM / HoMe**
- AWM：归纳对象是 `click/fill/scroll` 网页动作语法，迁移通用 agent 要换掉整个动作词表 → 收益低于成本。
- A-MEM：add-time 同步演化与"会话后异步批处理"节奏冲突，且绑 ChromaDB；只借"演化时只改 context/tags、不动正文"。
- HoMe：它是"优化记忆系统代码"的**评测驱动框架**（Docker + Bubblewrap + cgroup v2 + judge 模型），与本阶段"把记忆/反思跑起来"不同层。

---

## 3. 推荐复用优先级（给 Phase 1 的施工顺序）

| 级别 | 内容 | 理由 |
|---|---|---|
| **P0** | 本地 `ctx.sessionQuery` + `node:sqlite/FTS5` + evolve 的 bigram 编码 | 零新增依赖、零许可风险，直接满足"增量读取 + 有界读取 + 中文检索" |
| **P1** | 移植四份提示词/协议：ReMe `extract`（bucket 分类）、Letta `dream-prompt`（"只从语料学、不得越界搜文件系统"）、Hermes `_MEMORY_ROUTING_BLOCK`（一事实一库）、Hindsight `delta_ops`（id 寻址 + 未提及透传） | 全是纯文本，直接解决"记忆膨胀 / 双写 / 改写漂移"三个必踩坑 |
| **P2** | ACE 条目表示 + ExpeL 规则 diff | 给经验条目一套"打分 + 去重 + 合并"，不改架构 |
| **P3** | Letta 进程模型（最小权限反思子代理、短作业、预算闸门、事务边界）；Hindsight 溯源 schema | 架构级借鉴，留给 Phase 2/4 |
| **P4** | ReMe 官方插件**整体替换**现有 evolve；HoMe；A-MEM；AWM | 见 03 文档"为何不整体替换" |

---

## 4. 明确不采纳的两个诱人选项

1. **整体换装 ReMe 插件**：会形成"两套记忆系统并存"（ReMe 的 Markdown daily/digest + evolve 的 JSON+memory）。方案自身边界写着"不替换现有 evolve"；且 ReMe 需要常驻 Python sidecar（`reme start`），引入第二个调度者（必须关掉一侧 `jobs.dream_cron`）与第二个检索语义。**结论：可做隔离 profile 的横向试点，不作为主线。**
2. **引入向量数据库**：本机 `fastembed` + 朴素余弦（agent-fabric 已在用，0.6 向量 / 0.4 词面融合）即可，不需要 pgvector/Chroma/faiss。方案 §7 的"无需 GPU、Redis、独立向量数据库"得到实测支持。