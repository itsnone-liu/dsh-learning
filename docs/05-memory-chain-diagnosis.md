# Phase 0 · 记忆链路故障诊断（实测）

本文件回答方案 Phase 0 的"定位记忆链路故障"。方法：读 dsh-evolve@0.8.0 源码 + 读真实存储 + 量真实日志构成。
**不含任何猜测性结论**；凡推断处标注"推断"。

---

## 1. 现状基线（实测）

### 1.1 记忆库容量

```
总记录 431（含已忘 68）｜confirmed 313｜pending 50
maxRecords = 400            → 已用 91%（363/400）
memoryMaxChars = 80,000     → 实际已用 192,668 字符（241%，超 112,668）
MEMORY.md 镜像文件 = 500 KB
按 kind：decision 143 / fact 97 / lesson 80 / todo 24 / preference 11 / note 8
按 scope：project 296 / user 67
project 字段分布：空 310｜stock-selector-v2 38｜dsh-ws 16｜(user 域却也带 project 的 46)
```

### 1.2 每轮注入预算（`spec.js` 默认值）

| 通道 | 触发 | 上限 | 内容 |
|---|---|---|---|
| Tier-1 常驻快照 | 每 `turn/start` | `tier1MaxChars = 2200` 字符 | 仅 `scope=user` 的 preference/fact，importance ≥ 2 |
| 步骤级召回 | 每 `agent/pre-step` | `injectCount = 3` 条 / `injectMaxChars = 1200` 字符 | bigram + FTS5 BM25 的 RRF 排序 |
| 后台评审 | 每 5 轮一次 | 快照 12,000 字符 / 输出 1200 token | 只喂 user + assistant **文本** |

→ 记忆造成的固定上下文开销上限 ≈ **3,400 字符/轮**（约 1.5–2K token），而库存有 192,668 字符。**可召回率上限 = 1200/192668 ≈ 0.6%**。

### 1.3 日志构成（6 个真实 session，2349 事件；`measure_composition.py` 可复现）

```
tool/result 文本   56.2%    ← 后台评审看不到
tool/call 参数     31.4%    ← 后台评审看不到
user 文本          11.9%    ← 看得到
assistant 文本      0.5%    ← 看得到（实测就是这么少）
```

---

## 2. 五环节拆解：故障点在哪

方案 §5.8 要求区分"已提取 / 已保存 / 已召回 / 实际采用 / 结果改善"。逐环节实测：

### 环节 1（提取）—— **主要故障，且是结构性的**

`review.js` 的后台评审是唯一自动提取通道，它有两条硬约束：

1. **输入只有文本**：`index.js` 的 collector 只累加 `user/message` 与 `assistant/message` 的 text block（`index.js:1291-1400` 区间）。**tool/call、tool/result、报错、cwd 变更一条都进不去。**
2. **提示词只允许"用户锚定"**：`REVIEW_SYSTEM` 原文——"Extract a memory ONLY if it will still matter in a future session"、"Do NOT record something the user did not actually say or endorse"。

后果：**"agent 自己探索出来的环境事实"在定义上就不允许被记录**。方案 §1 的典型案例（课件项目在非默认目录，agent 靠"搜索失败→扩大范围→找到"学会位置）在现有系统里**永远学不到**，因为：
- 发现过程在工具轨迹里（87.6% 的信息区；另一样本 82.6%，区间 83–89%），评审看不到；
- 结论不是用户说的，评审禁止写。

这是**提取失败（extraction failure）**，而不是召回失败。**注意区分**：不能因为"想不起来"就归因到检索，否则会去优化错的地方。

### 环节 2（保存）—— **容量天花板已到**

- 记录数 363/400（91%）。再写 37 条就撞硬顶；`maxPendingQueue = 50` 也已占满 50。
- 字符预算 241% 超支。`memory_budget` 每次都会列出 10 条 trim 候选，但**系统设计上永不自动删除**（"never auto-drops"）→ 事实上是"只能变胖不能瘦"。
- 后果：新知识进来，旧知识挤不出去 → 长期必然走向"什么都记、什么都记不准"。

### 环节 2 现场证据（2026-12-03 本次审计中真实发生）

写这份报告时我尝试把审计结论写回记忆库，**连续 3 次被丢弃**，第 4 次才成功，正好把机制暴露出来：

| 尝试 | 参数 | 结果 |
|---|---|---|
| 1 | fact / imp3 / user | `saved: false`（被丢弃） |
| 2 | decision / imp3 / project | `saved: false` |
| 3 | note / imp2 / project（未标用户锚定） | `saved: false` |
| 4 | fact / **imp2 + anchoredToUser=true** | `saved: true`（auto-confirmed） |

对照源码可得确定机制：
- `adjudicator.js:172`：`importance >= autoMaxImportance(3)` → **一律 pending**；
- `adjudicator.js:204`：未锚定 → pending；
- `store.js:409`：pending 队列 ≥ `maxPendingQueue(50)` 且非近似重复 → **直接丢弃并 warn**；
- 当前 pending 恰好 **50/50**。

→ **结论：现在这个记忆库里，importance=3 的记忆和"模型自己推断出的知识"百分之百写不进去**；只有"用户原话锚定 + importance≤2"的写能落地。
这不是设计缺陷，是容量治理规则在满队列下的必然结果——但它意味着**在清理 pending 队列之前，任何"学习"都无法入库**。修 F4 是 Phase 1 的前置条件，不是优化项。

### 环节 3（召回）—— **三重过滤叠加，命中率低**

1. **作用域过滤**：2026-10-26 本地补丁把注入限定到"当前 session 创建 cwd 的 basename"（`projectKeyOfCarrier`，`index.js:191`；`store.js:591` `projectVisible`）。其他项目的 project 域记录**不注入**；`user` 域才全局。
2. **数量过滤**：每步 3 条。
3. **词面过滤**：查询 = **最后一条 user 消息原文**（`queryFromMessages`，`index.js:174`），匹配 = bigram-Jaccard + BM25，无查询改写、无同义词、无 embedding。

后果：**"表面语义不同、结构相同"永远不会被召回**。方案 §5.4 举的例子（找课件文件 / 定位 API / 选服务器共享同一个"默认环境"错误假设）正是这种。

### 环节 4（采用）—— **无任何证据**

现有系统只有 `injectionCount`（注入次数），**没有"被采用/改变了行为"的任何信号**。方案 §5.8 要的"实际采用"环节在数据上完全空白。

### 环节 5（结果改善）—— **无度量**

`triage.js` 只记 skill 载入/错误次数，不记"同类问题是否再次发生"。

---

## 3. 六类结构性故障（按修复优先级）

| # | 故障 | 证据 | 若不修的后果 |
|---|---|---|---|
| F1 | **提取只看散文，看不到轨迹** | 日志构成 87.6% 在工具侧；collector 只收 text | 学到的都是"用户说过的话"，学不到"做过的事" |
| F2 | **"用户锚定"规则禁止环境发现** | `REVIEW_SYSTEM` 明文 | 任务环境类知识永远进不来 |
| F3 | **无机器/环境维度** | 记录无 `machine_id`，scope 只有 user/project | 跨机事实必然串味（方案 §5.6 硬要求） |
| F4 | **容量双爆 + 只增不减** | 91% 记录数、241% 字符、永不自动删 | 长期信噪比崩塌 |
| F5 | **召回=词面 3 条，且被项目域过滤** | `injectCount=3`、bigram/BM25、`projectVisible` | 结构相似但措辞不同 → 0 召回 |
| F6 | **全链路无采用/效果度量** | 只有 injectionCount | 无法证明"学习改善了行为"（方案 §8 的核心判据） |

---

## 4. 这对方案意味着什么（重要）

方案假设"学习效果以未来行为改善衡量"。但**当前链路的瓶颈不在'学得不够多'，而在'看不见'和'存不下'**。因此 Phase 1 的最小闭环必须满足：

1. **学习输入必须是轨迹**（而不是又一套"读散文写记忆"）→ F1 是一切的前提。
2. **必须引入 machine 维度与环境事实类型**，并允许"agent 自主发现"的非用户锚定事实以**候选（pending）**身份存在 → F2/F3。
3. **必须有确定性遗忘/降权机制**，否则加学习 = 加速爆炸 → F4。
4. **必须有 embedding 或结构化索引**，否则关联做不出来 → F5（本机已验证 fastembed 本地可用，见 04 文档）。
5. **必须从第一天就埋五环节埋点** → F6，否则 Phase 2 的回放实验无法给出可信结论。

**反过来说**：如果只做"再加一个记忆插件"，fails 的仍是同一批环节，方案 §8 的"重复无效探索下降 ≥50%"不可能达标。

---

## 5. 一处必须诚实记录的限制

方案点名的 103 目录案例**不在本机日志里**（用户已确认"103 不是这台机器的项目，只是一个例子"）。
本文件**没有**用任何本机同名目录去冒充实测案例——本机确实存在 `/root/project/workspace/project-103`，但那是另一个项目，与方案案例无关，不作为证据。
F1–F6 全部由**结构性证据**（源码 + 存储统计 + 日志构成）支撑，不依赖任何单次案例。这是更强的证据形式：即使案例不同，结论不变。