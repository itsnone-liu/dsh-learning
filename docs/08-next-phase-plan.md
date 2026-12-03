# Phase 2 设计：从"逐条提取"到"跨经历研究"

> 触发：2026-12-03 用户审阅（Phase 0 审计 + Phase 1 施工记录 + Observer/Reflector 提示词 + Recall 代码）后给出的四条判断与 P0/P0/P1/P1 排序。
> 本文件是**对齐稿**：先把边界和接口钉死，再动手。凡标「待裁定」的都是需要用户一句话拍板的。

---

## 0. 审阅意见与代码事实的逐条对齐

| # | 用户判断 | 代码事实（本次复核） | 结论 |
|---|---|---|---|
| 1 | 逐 episode 提取，不主动探索历史 | `learner/observe.mjs:19` 一集一次调用；`searchCognition(ep.objective)` 只取 5 条**已有认知**，从不检索历史 episode | ✅ 成立 |
| 2 | Reflector 定位偏向"知识库维护者" | `learner/prompts.mjs:53` 原文 `Your job is to repair the knowledge base, not to summarise it`，操作集只有 ADD/EDIT/MERGE/RETIRE/NONE | ✅ 成立，需拆分 |
| 3 | 积压清理太慢 | 实际 `cli/nightly.mjs:89` 是 **limit: 10**（不是 20）；库内 **622 episode / 已观察 49 / 待观察 573** → 57 个夜晚（用户按 20 估的 32 天仍偏乐观） | ✅ 比审阅更糟 |
| 4 | 提示词规则固化过度 | `prompts.mjs:47` 硬编码 `<=300 chars`；`:40` 明令 `Never write advice like "understand the project structure first"` —— 这条**结构性禁止**方法论类知识 | ✅ 成立，且比审阅指出的更硬 |
| 5 | "结构相似经验召回率=0"过于绝对 | `docs/05` 的 0 是**未做实验的推断**；实测口径应为 recall 影子 29 次查询命中 2 次（7%），且查询是整句用户首句、库仅 11 条 —— 样本不足以声称"结构性为 0" | ⚠️ 接受纠正，docs/05 措辞待回填 |

补充事实（决定下面的设计）：

- episode 平均 3,410 字符（attempts 占 2,720），**prompt 上限 14,000 字符 → 单次最多塞 4 集原始 episode**。批量学习不能靠拼接，必须有压缩层。
- 622 集里 **546 集属于 stock-selector-v2**，且 3 个超长 session 就占了 146+119+103 = 368 集（59%）。**学习单位不换，怎么加预算都救不回来。**

---

## 1. 边界原则（本阶段唯一不能妥协的东西）

> 确定性程序负责**能不能学、学到的东西能不能信、花了多少**；模型负责**学什么、怎么关联、怎么解释、抽象成什么**。

具体到代码：

| 层 | 归属 | 允许做的事 | 禁止做的事 |
|---|---|---|---|
| 采集/解码/索引/预算/闸门/留痕 | 确定性代码 | 选种子（salience）、检索原语、跨 session 佐证校验、去重、容量、限额 | 决定"这条经历值不值得研究"、决定关联方向 |
| 观察/关联/反思/抽象 | 模型 | 自由生成研究方向、自由选择检索原语、形成解释与方法论、判断"没有新认知" | 直接写库；绕过证据要求 |

因此 **Associator 不是"向量检索 + 阈值"**，而是一个**有工具的、有序预算的研究者循环**：检索原语是确定的，研究路线是模型自己走的。

---

## 2. 学习单位：episode → session/chunk 的两级 map-reduce

### 2.1 实测投影（本机 2026-12-03）

| 口径 | 单位数 | 输入字符 | 折合 token | 需要夜晚数（10 次/晚） |
|---|---|---|---|---|
| 现状：逐 episode | 573 | ≈ 1.95 M（原始） | ≈ 650 K | **57** |
| 改后：session 摘要 | 39 | ≈ 170 K（压缩后） | ≈ 57 K | **1**（map 阶段再 +48 次 ≈ 2 晚） |

压缩比约 **11:1**，靠的是"同一 session 内的 146 集共享同一个任务目标"，不需要模型先压缩，是结构性的。

### 2.2 两级结构

```
L1 map   : chunk(≤12 episodes, ≤6K chars) → 局部笔记(≤1.2K chars)  [仅超长 session 需要]
L2 reduce: session digest(笔记序列 or 短 session 原始) → 一次观察/研究
```

- 短 session（≤12 集）：直接进 L2，一次调用。
- 超长 session（146/119/103 集）：L1 切块（按 turn 顺序，块内保留 objective + 失败转折 + 结果），L2 只看笔记。
- **chunk 边界由确定性规则给（顺序 + 字符预算），块内"哪些尝试重要"由模型在 L1 里判断。**

### 2.3 增量

`sessions_learned(session_id, learned_until_seq)` 表。每晚只处理"有新 turn 的 session"，一次调用；无新 work 的 session 不重学。

---

## 3. Associator：研究者循环（P0）

### 3.1 工具面（确定性，唯一输入输出接口）

| 原语 | 语义 | 复用 |
|---|---|---|
| `ep.search(q, {project,outcome,limit})` | 历史经历检索（FTS5 + bigram） | 复用 `lib/bigram.mjs`，新建 episode FTS 表 |
| `ep.get(id)` | 单集全文（压缩后） | `store/db.mjs` |
| `sess.digest(session_id)` | 会话摘要 | §2 |
| `cog.search(q)` / `cog.get(id)` | 已有认知 | 已有 |
| `pattern.failures({project,window})` | 失败指纹聚合（deterministic group by digest） | 复用 report.mjs 逻辑 |
| `pattern.repeats()` | 重复无效探索分组 | 已有基线查询 |
| `stats()` | 库容量/分布 | 已有 |

### 3.2 循环（每种子）

```
seed ──▶ [PLAN]  模型输出 1–3 个研究方向(自由文本) + 每个方向要调的原语/参数
      ──▶ [TOOLS] 确定性执行，返回证据（截断到预算）
      ──▶ [PLAN?] 至多再一轮（新证据引出新方向）
      ──▶ [CONCLUDE] 模型必须给结论：
             NOTHING | NEW_COGMENT(kind,...) | REFINE(cog_id,...) | METHODOLOGY(...)
```

预算（硬上限，`config.llm` 同级）：种子 ≤40/晚、每种子模型调用 ≤3、工具调用 ≤9、单种子证据 ≤6K 字符、全晚输入 ≤120K token。

### 3.3 种子怎么选（确定性 salience，不是触发规则）

只按"值得看的便宜信号"挑，**不预设研究内容**：

1. `outcome=failed` 且 `signal` 为空（失败未被解释）
2. 同一 `failure digest` 第 ≥2 次出现（重复无效探索）
3. 新出现的 env_fact 与库内 active 事实**冲突**（同槽位不同值）
4. 长时间未被任何认知命中、且有工具轨迹的 session（"空白区"）
5. 定点：用户/人工指定（`cli/research.mjs --seed <episode|query>`）

### 3.4 留痕（Phase 2 评估的原料）

新表 `research_trail(seed, direction, tool, args, hits, conclusion, cognition_id)`：**研究方向是模型写的原话**。这张表既是审计凭证，也是"关联器到底有没有用"的唯一证据来源。

---

## 4. 认知分层与闸门（决定"抽象"能不能落地）

现状只有 5 类，且 300 字符。新增两类，**只由研究者循环产出**：

| kind | 语义 | 长度 | 生效条件（纯确定性闸门） |
|---|---|---|---|
| `insight` | 对工作方式的理解（如"该项目验证门槛是 pytest 全绿"） | ≤800 | 证据跨 **≥2 个不同 session** → 直接 active |
| `methodology` | 可迁移的方法（跨任务/跨项目） | ≤1200 | 证据跨 **≥3 个 session** 或 **≥2 个项目** → 直接 active |

**不做人工审批（2026-12-03 用户裁定）。** 人工点"通过"等于人来完成抽象，是设计上的倒退。抽象能否成立由**证据跨度**这一确定性条件担保；人只做**事后知情**：

- 每晚运行结束时，新增的 `insight`/`methodology` 及其证据写入 `learning.log` 的 `abstractions` 字段，并在 `dsh-learning status` 里单列一节；
- 汇报内容 = 结论原文 + 它所依据的 session 列表 + 与既有认知的关系（新增/修订/取代）；
- 人是**审计者**，不是**门禁**：觉得不对就 RETIRE（记 `retired_reason=human_rejected`），这条会成为同类抽象的负样本。

保留原有 5 类与原有闸门不变（`curate.mjs` 已验证）。**跨 session 佐证是唯一新增的硬规则**——它同时解决了"单集推断不可信"和"允许抽象"这对矛盾：允许写抽象，但必须由确定性的证据跨度来担保。

## 5. Reflector / Curator 拆分（P1）

| | Researcher（新，占原 Reflector 位置） | Curator（保留，`learner/curate.mjs` 扩） |
|---|---|---|
| 职责 | 读经历、提问题、探索历史、形成解释、抽象方法 | 证据校验、去重、合并、修订、退役、版本 |
| 驱动 | 模型自主（工具面） | 确定性规则 + 少量模型判定（合并/改写） |
| 频率 | 每晚，受种子预算 | 每晚末尾 + 每周一次全库 |
| 输出 | `research_trail` + 认知提案 | 库的最终状态（active/candidate/retired） |
| 失败模式 | 学不到东西（可接受，日志诚实） | 库膨胀/污染（必须挡死） |

`REFLECTOR_SYSTEM` 里"repair the knowledge base"的措辞**只属于 Curator**；Researcher 用新提示词，第一句是"你在研究一个反复发生的问题，不是在整理记忆"。

---

## 6. 提示词松绑（只对 Researcher / insight 生效）

保留（对全部 kind）：必须引 `sessionId:seq` 证据；不得把推断写成事实；不得记录瞬态状态/计划文档/评审结论；一事实一条。

放开（仅 insight/methodology）：不要求"写成可执行的命令"；允许写原因、适用范围、反例；长度上限 800/1200；允许描述"问题结构"而不是"下一步做什么"。

删除：`Never write advice like "understand the project structure first"` —— 改为"不要写空话；若建议无法证伪或无法落到具体情形，则不要写"（把"禁抽象"换成"禁无信息量的抽象"）。

---

## 7. 注入（P1，唯一触碰生产的一步）

- 挂在 `agent/pre-step`，仅 active 行，≤3 条 / ≤1200 字符，带 `<learned-knowledge>` 包裹与来源 id。
- 开关：环境变量 `DSH_LEARNING_INJECT=1`，默认关；`PAUSE` 一票否决。
- 实验设计：按 session id 哈希分半（确定性），A=注入 / B=不注入；每周比较**重复无效探索率**（当前基线 11 次/7 天）与工具失败率。
- 硬约束：注入内容永不写"必须/立即"；只陈述事实与适用条件；冲突时以当轮实际观察为准（提示词明写）。

> 待裁定 ②：这一步要改 `/root/.dsh/profiles/feishu/cordis.patch.yml`（生产桥）。备选：先只在隔离 profile / 本地实验会话注入。

---

## 8. 里程碑与验收（可量测，不看"感觉"）

| # | 里程碑 | 验收判据（全部要跑出数字） |
|---|---|---|
| P2-0 ✅ **已完成 2026-12-03** | 学习单位换成 session/chunk + 积压一次性消化 | 实测 39 单位 / 197 次调用 / 8.6 分钟 / ≈22 万 token；重跑 `sessions=0, calls=0`；单 chunk ≤6K 字符（见 docs/07 §7） |
| P2-1 | episode FTS + 7 个检索原语 | 任取 10 个研究问题，原语能召回相关历史（人工抽检 ≥7/10 命中） |
| P2-2 | Researcher 循环 + trail 留痕 | 30 个种子跑完，`research_trail` 完整；产出 ≥5 条跨 session 检出的模式（人工确认 ≥3 条成立） |
| P2-3 | insight/methodology 闸门 | 单 session 证据的 abstract 提案 100% 停在 candidate（有测试） |
| P2-4 | Curator 周任务（合并/退役/版本） | 全库近重复合并；active 永不超 300 条 / 12 万字符 |

**P1-3 验收（原计划，回填）**：找出 ≥3 组"结构相似但措辞不同"的历史 episode —— 这正是 P2-1/P2-2 的核心指标，不再单独做向量阈值实验。

---

## 9. 裁定结果（2026-12-03）

| # | 事项 | 结论 |
|---|---|---|
| 1 | 积压一次性消化 | **批准**，争取一次 backfill 跑完（含超长 session 的 map-reduce） |
| 2 | 注入位置 | **先隔离**（隔离 profile / 本地实验会话做 A/B），验收后再谈生产 `feishu` profile |
| 3 | 抽象类生效方式 | **不设人工审批**：跨 session 佐证为唯一闸门，抽象完成后向用户汇报（见 §4） |
| 4 | 验收素材 | **可以做**：用本机同构案例（stock-selector-v2 超长 session 重复探索、dsh-ws 同一命令重复 6 次）做 Associator 验收，不碰 103 路径、不设触发规则 |

### 随之修正的两处偏见

- §7 的注入 A/B 仍然保留，但**生产注入无限期推迟**，Phase 2 的全部验收在隔离 profile 内完成。
- 「人工确认」从流程里删除后，**汇报质量就是安全网**：§4 的汇报字段必须足以让人独立判断真假，否则等于没有监督。


---

## 10. 第二次审阅（2026-12-03-2）的四点修正与落地

| 审阅意见 | 落地方式 | 代码位置 |
|---|---|---|
| ① 证据数量 ≠ 认知正确性 | 计数只作为**最低门槛**；研究者提示词强制"提出任何泛化前先找反例"，并把 `boundary`（适用边界）与 `counterexample`（找过什么反例）**写进认知行**（`cognition.counterexamples`），人可据此判真假 | `learner/research.mjs` `applyConclusion`、`learner/curate.mjs` |
| ② 不能只从失败中学习 | 种子配额里**预留开放式抽样**（默认 40%）对成功工作取样；失败种子有上限，剩余名额由开放样本补满。抽样用日期哈希，可复现、不重复 | `learner/research.mjs` `selectSeeds` |
| ③ 不同任务用不同模型 | `llm.models` 四档：`extract`/`digest` = `deepseek-v4.1-flash`，`research`/`reflect` = **`deepseek-v4-pro`**（用户 2026-12-03 指定）；实测 thinking 开启会空正文/协议漂移，故研究者仍 `enable_thinking:false` | `config.mjs`、`learner/llm.mjs` `withModel` |
| ④ 覆盖率 ≠ 学习完成率 | `sessions_learned.learn_state` 四态：`understood` / `partial`（部分被审核拒绝）/ `blocked`（全被拒）/ `empty`；`learnStateCounts()` 可随时对账 | `store/db.mjs` |

### 仍未做（明确记账）

- 🔴 **脱敏未执行**：本仓库当前是 public，`docs/06/07` 仍含真实路径、机器指纹、业务项目名、凭据位置。计划（用户已选方案 3）：主库回 private + 另建脱敏公开镜像 + 审计**全部 git 历史**（不只是 HEAD）。**在它完成前，不应再把含证据类内容的提交推上去。**
- `learn_state` 已建表但 nightly 尚未写入（下一次接）。
- `reflect`（周级认知体系反思）只有模型档位，没有调度器。
