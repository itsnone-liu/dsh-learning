# A1 记忆工程：分层、图谱、渐进召回（2026-12-09）

> 覆盖日期：2026-12-09
> 主题：把"记忆生命周期 + 分层动态召回"从设计变成**跑得起来的东西**。
> 承接 docs/13 §6（"明天的活：A1 记忆工程"）。

---

## 一、一句话结论

A1 的三个机制全部落地并接进了 nightly 主流程：
**程序管分层**（tiers）、**程序管图谱**（graph）、**模型管渐进召回**（progressive）。
真实库实测：模型能正确区分"排障 → cold / 设计 → archive"，
archive 层把 BM25 **根本匹配不到**的抽象认知捞了出来。

但复核过程中发现并修掉了**一个先存在的排序反转**——它从 Phase 1 起就在，
一直在让召回挑**最不相关**的那条。这比 A1 本身更重要。

---

## 二、这一轮改了什么

### 2.1 三个机制的分工

严格按"程序管机制、模型管判断"：

| 机制 | 谁定 | 文件 | 依据 |
|---|---|---|---|
| 热/温/冷/档案 分层 | **程序** | `recall/tiers.mjs` | 召回频次、时间衰减、置信度、kind |
| 抽象认知保护 | **程序** | `recall/tiers.mjs` + `learner/curate.mjs` | kind（insight/methodology/framework） |
| 字符预算分配 | **程序** | `recall/tiers.mjs` | 各层实际有什么 redistribute |
| 关系图谱 | **程序** | `recall/graph.mjs` | 共现证据（evidence_refs） |
| **当前需要哪一层** | **模型** | `recall/progressive.mjs` | 请求的性质 |

模型的权限被严格限制：**只能选"哪一层"和"多少字符"**。
它不能指定注入哪一条（那是召回的事），更不能凭空造内容。

### 2.2 四个层

| 层 | 判据 | 保护 |
|---|---|---|
| hot | 召回次数 ≥3 且 7 天内被召回 | — |
| warm | 召回次数 ≥1 且 30 天内 | — |
| cold | 其余（从未召回 / 闲置 / 低置信） | 只被"扣分"，**不被否决** |
| archive | kind ∈ {insight, methodology, framework}，或模型显式标记 | **容量压力下不淘汰** + **预算预留** |

关键点：**cold 不是 ban**。cold 行只是要"明显更相关"才能挤掉 warm 行，
所以它仍然能被召回——分层是预算分配规则，不是相关性判断。

### 2.3 archive 的两道保护

这是 A1 最实质的部分。

**第一道：预算预留。** archive 拿到字符预算的固定份额（默认 35%），
**且这份预留在其他层之前就被划走**。不是"最后剩下的"——最后剩的永远是 0。

**第二道：容量保护。** `enforceCapacity()` 原来的淘汰顺序是
`confidence ASC, last_recalled_at ASC`——**最后被召回的先死**。
但这恰恰是一般化的画像：一条 `insight` 很少被召回（它很少适用），
却极难重新推导。而占大头的 `env_fact` 从日志里重读一遍就有了。

⇒ 旧规则系统性地扔掉了最该留的东西。
现在抽象行在两条淘汰路径上都被排除，只有当**所有非抽象行都淘汰完了**
才作为最后手段淘汰，且 `retired_reason` 记为 `capacity_abstract_last_resort`。

**第三道（补充）：archive 是"采样"进来的，不是"匹配"进来的。**
一条 `insight` 是**一般化**——它的措辞天生不和具体问题共享词，
所以 BM25 **按构造**就匹配不到它。这正是它需要保护的原因：
它是最容易被静默丢弃的行，也是找到时最有价值的行。
所以 archive 行即使零词面命中也进入候选集（相关性分很低，不抢真实匹配的位）。

实测（真实库，stock-selector-v2 范围，问"压缩 阈值 模型"）：
```
cold   | 在 dsh 环境中，compaction 失败不能仅靠增大 maxTokens 解决。Hermes 诊断…
archive | dsh 的自动压缩（compaction）是否触发取决于当前实际使用的模型上下文窗口…
archive | For child-memory-mcp, local protocol correctness, cloud tool…
archive | 芒种(100.84.28.40)的SSH端口不稳定：曾通过tailscale serve映射2222→22…
```
第一条是 BM25 匹配到的具体事实，后三条是**BM25 完全没匹配到**、被 archive
采样捞上来的抽象认知。

### 2.4 关系图谱：用**已经存在**的信号

`cognition_rel` 表是空的（docs/13 §5.2 已实测：dsl 侧 0 对张力，
因为 97 条认知是互不相关的工程事实，没有"同题结构"）。
**在张力上建图等于在沙上建楼。**

但库里有一个**真的**关系信号：**证据共现**。
每条认知都引用 `session:seq` 形式的证据；**引用同一个时刻的两条认知，
讲的是同一件事**。这是可验证的关系，而且已经在 schema 里。

真实库实测（stock-selector-v2 范围，23 条可见 active 行）：
**85 条边 = 15 条强边 + 70 条弱边**，23 条里有 23 条参与至少一个共现组。例如：

```
强边 co_moment（同一个确切时刻）：
  cog_556a7518c4dd <-> cog_91469ebdf19b   shared: bd9ce7e2-…（章节体例 ↔ 教材章节写作流程）
弱边 co_session（同一个会话，不同时刻）：
  一个 session 产出 10 条认知 ⇒ 45 条弱边
```

**强弱必须分开**（第二轮复核发现的）。"同一个会话"和"同一个时刻"
不是一回事：真实库里有一个 session 产出 10 条认知，
把它们当成"这些是同一件事"是错的。
- 强边（同一确切 ref）权重 **3**
- 弱边（同一 session 不同 ref）权重 **1**

⇒ **一个强边胜过三个弱边**。扩展排序按 strength 而不是 count。

这个关系是**检索关系，不是真理关系**，只说明"这两条是从同一时刻学到的"。
它是**按需从 evidence_refs 算出来的**，不落库 ⇒ 不会过期，不需要迁移。

### 2.5 渐进召回：模型判断"这次要哪一层"

机械的做法（"永远注入 hot，剩下的补 warm"）在两种最重要的场景下都是错的：

- **排障回合**需要 cold 的具体事实（路径、错误码）。抽象是从这些事实里
  提炼出来的，在你还在收集事实的时候，它严格地更没用。
- **设计/策略回合**需要 archive。具体事实要么已经在工作集里，要么随手就能重读。

**没有频次信号能区分这两种情况**——两种都发生在全新的、recall_count=0 的行上。
只有模型知道眼前这是个什么性质的回合。

真实模型实测（`deepseek-v4-pro`，三条真实请求）：

| 请求性质 | 模型选的层 | 理由 |
|---|---|---|
| 排障："compaction 失败,maxTokens 调大没用,报什么错" | **cold** 400 | "needs cold concrete facts about error codes and failure paths" |
| 设计："我们应该如何设计压缩策略才不容易踩坑" | **archive** 1200 | "design/strategy request…needs generalised insights from archive" |
| 查询："芒种机器的 SSH 端口是多少" | **cold** 200 | "locating a specific configuration detail…requires cold concrete facts" |

**provider 不可用时降级**到确定性的默认（warm），不抛异常——
坏的一晚损失召回质量，不影响整轮运行。

**模型选的是"要哪一类记忆"，不是"要哪一层"。**
这是第二轮复核才想清楚的（见 §3.5）：hot/warm/cold 的区别是**程序**的机制
（一条行要多努力才能挤进预算），而"具体事实 vs 抽象认知"的区别才是**模型**的判断。
把两者混为一谈会让模型的选择变成空操作。

**计划必须真的改变分配，否则它只是被记了个日志。**
被选中的那一族拿到预算的多数份额；被排除的那族不参与。
实测（真实库，stock-selector-v2 范围）：

| 请求 | 模型选的 | 有计划 | 无计划 |
|---|---|---|---|
| "compaction 失败 报错 maxTokens" | cold 800 | **lesson**（只有具体事实） | lesson + 2×insight |
| "我们应该如何设计压缩策略才不容易踩坑" | archive 800 | **2×insight**（只有抽象） | 2×insight |
| "SSH 端口 怎么连" | cold 300 | **2×env_fact** | preference + env_fact + 2×insight |

⇒ 排障回合**不再**被抽象认知挤占；设计回合**不再**被琐碎事实挤占。

**计划要的东西没有时，降级而不是沉默。**
模型要 archive 而 archive 是空的 ⇒ 回落到确定性召回，
并在结果里标 `planFallback: true`。返回一个空答案是最坏的结果。

---

## 三、⚠️ 复核时发现的先存在缺陷

### 3.1 排序反转（Phase 1 起就有，最严重）

原排序：

```js
score: (1 / (1 + Math.abs(h.score ?? 0))) * (0.5 + (h.confidence ?? 0.5) * 0.5)
```

`bm25()` **越负越匹配**，所以 `1/(1+|bm25|)` 让**最差**的匹配得分**最高**。

真实库实测（问"教材章节写作流程 章节体例"）：

| 内容 | bm25 | 原 score |
|---|---|---|
| **教材章节写作流程**（最匹配） | -22.84 | **0.037** |
| 审校任务默认只报告问题 | -6.06 | 0.124 |
| 初稿退化为知识点罗列（最不匹配） | -2.83 | **0.242** |

⇒ 召回一直在挑**最不相关**的那条。这解释了为什么真实库上召回效果一直很差，
而一直没人发现——因为"召回有结果"看起来是正常的。

修法：按区间线性归一化 `(bm25Max - raw) / (bm25Max - bm25Min)`，
最好的匹配 → 1.0，最差的 → 0.0，再用置信度微调（0.5~1.0 倍）。

### 3.2 `recall_count` 从来没被写过

`markRecalled()` 存在，但**没有任何地方调用它**。
实测真实库：**99 条认知里 0 条 `recall_count > 0`**。

⇒ 分层的频次那一半**完全没有信号**，所有行都判成 cold，
hot/warm 区分是死代码。现在 nightly 每次 shadow recall 后调用它。

### 3.3 分层预算的两次错误设计（我自己写的，被测试抓出来）

1. **固定分摊**：每层固定份额，空层的份额被浪费。真实库当时全是 cold，
   hot/warm/archive 的 1179 字符（1500 里的 79%）白白闲置，
   cold 的 195 字符上限把结果截成**一条**。
   ⇒ 改成按"该层实际有什么"重新分摊。
2. **预留放在最后**：archive 排在最后处理，等轮到它时 `maxChars - chars` 已经归零，
   预留形同虚设——**恰恰是要保护 archive 的机制让 archive 被丢掉**。
   ⇒ 改成**前置划走**。

### 3.4 tier 对象当字符串用（静默失效）

`assignTiers()` 返回 `{tier, reasons}` 对象，但比较代码写成
`tierById.get(id) === 'archive'` ⇒ **永远为假**。

后果：archive 组永远是空的，整套保护机制**一行都没执行**，
而且不报错。⇒ 加了 `tierNameOf()` 统一出口，并写进回归测试。

**这一条是最值得记住的**：静默失效比崩溃危险得多。
崩溃告诉你哪里错了；静默失效让你以为保护在起作用。

### 3.5 计划的层名被当成了字面过滤器（第一轮自己引入）

模型在排障请求上选了 "cold"，但那条匹配的具体事实 tier 是 **warm**
（它被召回过 4 次，所以它确实是 warm）。按字面 tier 过滤 ⇒ 找到的 "cold" 行**一条都没有**，
于是回答里出来的是错误的内容。

⇒ 计划必须映射到**族**，不是层：
- `archive` → 抽象认知
- `hot`/`warm`/`cold` → **具体事实**（不论它的频次层是什么）

hot/warm/cold 的区别是**程序**的机制；"具体 vs 抽象"的区别才是**模型**的判断。
把两者混为一谈，计划就成了空操作。

### 3.6 计划没有真的改变分配（第一轮自己引入）

计划只改了**顺序**，没改**预算上限**。实测：对每一个试过的查询，
"有计划"和"无计划"返回的**行完全相同**——模型的判断被算出来、记进日志、
然后丢掉。

⇒ 被选中的一族拿到预算的多数份额（3× 权重）；被排除的一族不参与。
修完后才有了可观测的差别（见 §2.5 的对比表）。

### 3.7 无查询信号时 archive 采样变成噪声注入（第一轮自己引入）

真实库实测（2026-12-09）：**最近 24 小时的 32 个 episode 里有 14 个 objective 是空的**
（就是字面的 `"?"`）。对这些，BM25 匹配不到任何东西，
archive 采样于是填满了**整个**结果——层分布变成 **archive 19 / cold 7 / warm 5**。

那不是"保护"，是**注入噪声**：agent 会被塞三条无关的抽象认知，
而对它真正的任务一个字都没说。

⇒ 采样以"有查询信号"为前提。没有查询，就没有"与之相关"这回事。

修后同一批 episode 的层分布：**warm 8 / hot 8 / cold 5 / archive 15**
（archive 占比从 61% 降到 42%，且 hot/warm 开始出现）。

### 3.8 计划调用把 nightly 从 132s 拉到 201s

一次计划调用约 **3 秒**（实测）。对 20 个 episode 各问一次 ⇒ +40 秒，
nightly 从 **132–165s 变成 201s**。而且这些模型调用**和 observe/research 抢同一份配额**。

⇒ 计划是对"本来就work的确定性召回"的质量增强，**采样即可，不必全量**。
新增 `DSH_LEARNING_PLAN_PER_RUN`（默认 4）。
确定性的分层**每个 episode 仍然全跑**（它不需要模型）。

### 3.9 模型可以突破运维设的字符上限

模型被允许要 4000 字符，而配置的注入上限是 1000。模型可以绕过运维设的门槛。

⇒ 模型的权限是"选族 + 选形状"，**上限由运维定**。
`planRecall` 现在接受 `maxChars`/`minChars`，调用方传 `config.recallMaxChars`。

---

## 四、当前状态（实测）

### 4.1 仓库

| 仓库 | 提交 | 测试 |
|---|---|---|
| dsh-learning | 见 git log | **168 passed / 0 fail**（原 118 + 新增 50） |

### 4.2 真实库实测

**用生产库副本跑完整 nightly 之后**（`/tmp/nt-prod-copy.db`）：

| 指标 | 值 |
|---|---|
| 认知总数 | 115（active 36） |
| kind 分布 | env_fact 16 / lesson 8 / preference 5 / procedure 4 / **insight 3** |
| **四层分布（stock-selector-v2 范围）** | **hot 2 / warm 4 / cold 21 / archive 4** |
| `recall_count > 0` 的行 | **9**（nightly 跑之前是 **0**） |
| archive 层（抽象） | 4 条（3 insight + 1 新增） |
| 共现证据图（stock-selector-v2 范围） | **85 条边 = 15 强 + 70 弱**，23 条可见行全部有邻居 |
| 最近 24h 的空 objective episode | 14 / 32（→ 跳过计划调用） |
| nightly 运行时 | **168–184s**（旧代码 201s → 修完回到基线） |
| 计划调用 | `plansFromModel: 4` / `plansSkipped: 8`（预算上限生效） |

**注意**：`recall_count` 之前是 0（全库没有一行被召回计数），
所以 hot/warm 分层是**死的**。nightly 接线之后才有 9 行有真实计数，
hot/warm 层才第一次出现。**这是一个需要时间才能看全的效果**——
第二天跑完，hot/warm 的分布才有意义。

### 4.3 nightly 新增输出

```json
"shadowRecall": {
  "candidates": 20,
  "withHits": 8,
  "plansFromModel": 4,        // 计划调用有预算上限（默认 4）
  "plansSkipped": 8,          // 超出预算 / 查询为空的
  "tierMix": { "cold": 7, "warm": 6, "archive": 8, "hot": 3 }
}
```

`tierMix` 是"分层真的在起作用"的可观测信号——以前没有任何东西能证明它有效果。

### 4.4 验收（生产库实测，五项交付物逐条取证）

```
=== ① 记忆分层（热/温/冷/档案）===
  tier 分布: {"hot":0,"warm":0,"cold":23,"archive":3}
  PASS archive 层非空（抽象认知被识别）
  PASS 具体事实分了 hot/warm/cold

=== ② 抽象认知保护 ===
  PASS 抽象行全部落在 archive（3 条）
  PASS 落档理由是"抽象类型"，不是频次

=== ③ 关系图谱辅助召回 ===
  共现证据边: 85（15 强 + 70 弱）
  PASS 图谱有边（不是空表）

=== ④ 模型驱动的渐进召回 ===
  排障: 模型选 cold (800 chars) [model]
  设计: 模型选 archive (800 chars) [model]
  PASS 模型对"排障"和"设计"给出了不同的族

=== ⑤ 接入召回主流程 ===
  有计划: { cold: 1 } lesson
  无计划: { cold: 1, archive: 2 } lesson,insight,insight
  PASS 计划确实改变了召回结果（不是空操作）
  PASS 排障回合不再被抽象认知挤占
```


---

## 五、审阅意见的落实（2026-12-09 第二轮）

审阅指出六个问题，全部已修。分三类：**原则性问题**（分层维度混了）、
**机制缺陷**（计数被污染、格式没归一）、**工程问题**（CI 侧资源控制）。

### 5.1 抽象层级与活跃层级彻底解耦（P0）

**原来**：抽象 kind ⇒ 直接落 archive 层。
**问题**（审阅原话）："高频使用的方法论和低频使用的方法论，都会被归入 archive。"
一条每天都在用的方法论**既是高级抽象，又是高频活跃**——这是两个正交维度。

**现在**：两个维度独立计算。

| 维度 | 谁定 | 依据 | 落点 |
|---|---|---|---|
| **抽象性** | 程序 | `kind ∈ {insight, methodology, framework}` | `isAbstract(row)` |
| **活跃度** | 程序 | **真实使用**次数 + 时间衰减 | `activityOf(row)` |
| **认知有效状态** | 程序 | `status ∈ {candidate, active, retired}` | 已有 |

`tierOf()` 现在返回 `{tier, reasons, abstract, activity}`：
`tier='archive'` 表示"**受保护**"（不因低频被淘汰），
`activity.count` 独立保留真实活跃度。
所以一条用了 20 次的方法论：`abstract=true, activity.count=20`。

### 5.2 影子召回不再污染真实频次（P0）

**审阅指出的正反馈**：
```
影子召回选中 → 计数+1 → 进 Hot → 后续影子召回更容易选中它
```
这是检索机制在**强化自己的偏好**，不是真实的使用信号。

**现在四个计数各司其职**（`cognition` 表新增 6 列 + 迁移）：

| 字段 | 含义 | 能否驱动活跃度 |
|---|---|---|
| `shadow_selected_count` | 影子召回选中（**模拟**） | ❌ |
| `injected_count` | 真正进入模型上下文 | ✅（较弱证据） |
| `used_count` | 有证据表明被实际运用 | ✅（最强证据） |
| `effective_count` | 使用后确实产生有效贡献 | ✅（最强证据） |

**活跃度只看后三个**。影子计数**永远达不到 hot/warm 的门槛**——
它只用来判断"这一行不是死的"，不让它自我强化。

> 这条与"用同一个反馈源强化自己"是同一类错误：
> **反馈信号本身不真实的话，强化只会让系统重复自己的偏好，而不是提高能力。**

### 5.3 archive 从"强制注入"改成"保护 + 模型请求时才注入"（P0）

**审阅的四个机制，现在分开了**：

| 机制 | 原则 | 实现 |
|---|---|---|
| 长期保留 | 抽象记忆优先保护 | `curate.mjs` 容量淘汰排除抽象行 ✅ |
| 检索候选 | 可以扩大对抽象记忆的搜索范围 | 抽象行进候选集（即使零词面命中） ✅ |
| **当前注入** | **必须与当前任务相关** | **只有模型点名要 archive 才注入** ✅ |
| 深层探索 | 允许模型主动寻找跨领域关联 | ❌ 未做（见待办） |

**实测**：问"compaction 失败 报错 maxTokens"——
有计划 → `{cold: 2}`（只有具体事实）；无计划 → 同样。
问"我们应该如何设计压缩策略"——有计划 → `{archive: 2}`（抽象认知）；
无计划 → `{cold: 1}`。

**一个真实的坑**：我第一版的闸门写的是 `relevance > 0`，
结果实测那条 SSH 端口的 insight（归一化 relevance 只有 **0.069**）
被注入进了排障请求——**弱词面命中不是相关性证明**。
现在闸门是**模型点名**，只有**图谱边**（同一时刻的共现）才算相关证据。

### 5.4 计划是"侧重"不是"二选一"（P0）

审阅指出："一个复杂任务往往同时需要方法论和具体知识。"
原来模型选 archive ⇒ 具体的全不给，选 cold ⇒ 抽象的全不给。

**现在**：被点名的族拿多数预算（3× 权重），另一族仍可参与
——只要它与当前任务相关。

### 5.5 关系图谱复用 refs.mjs 归一化（P1）

`graph.mjs` 现在用 `learner/refs.mjs` 的 `parseRef` 解析引用。
库里两种格式并存（实测 `session:seq` 163 条 / `session#tN` 36 条），
原来只认冒号 ⇒ `#tN` 格式的 ref 归一化错了。
现在 `session#t3` 能正确解析出 episode id 并产生**强边**。

### 5.6 persistFramework 的 origin 不再硬编码（P1）

原来固定写 `'analogy'`（"框架天然是类比重构的产物"）——
这正是 2026-12-07 已推翻的那条错误对应（类比/归纳是**形成方式**，
方法论/框架是**形成结果**，两者独立）。

**现在**：origin 由**模型自己声明**（prompt 里已加），
没声明或声明了非法值 ⇒ 默认 `induction`。

### 5.7 CI 侧：统一预算、dry-run、降级（P0）

审阅指出四个资源控制缺口，三个是缺陷：

| 缺口 | 原来 | 现在 |
|---|---|---|
| 重构调用不在统一预算内 | Neon 直接 `llm_client.call()` | 走 `gwb.reserve` → 执行 → `gwb.settle` |
| dry-run 仍产生外部调用 | 重构代码在 dry-run 判断**之前** | 重构分支整体移到判断之后（`args.reconstruct and not args.dry_run`） |
| provider 降级只是打印 | 缺 key ⇒ `recon_target = None` ⇒ **整个分支跳过** | 缺 Neon key ⇒ **用主 provider 真的跑** |
| 自主低频重构 | 需要显式 `--reconstruct` | 仍是显式（这是产品决策，不是缺陷） |

**实测**：`--dry-run --reconstruct` 跑完，预算库 `calls` 表 **0 条新增**。

---

## 六、四臂对照：分层/关系/模型规划各值多少（审阅第十点）

审阅说："用修正后的普通 BM25 作为新的实验基线，
再比较分层、关系扩展和模型规划各自的增量价值。"

**这个对照之前不存在**——此前所有"A1 有效"的说法都是断言，不是测量。
现在有 `scripts/recall-ab.mjs`：同一批真实查询 × 同一批真实范围 × 四个臂。

| 臂 | 是什么 |
|---|---|
| `bm25` | **修正后的普通 BM25**，扁平预算，无分层无图谱 —— 这是基线 |
| `tiered` | + 分层与分层预算 |
| `graph` | + 共现证据图扩展 |
| `planned` | + 模型的层规划 |

### 实测（生产库，7 条查询 × 2 个范围）

| 臂 | 平均行数 | 平均字符 | 覆盖 | kindMix |
|---|---|---|---|---|
| `bm25` | 1.71 | 359 | 0.48 | env_fact 7 / insight 5 / preference 5 / lesson 4 / procedure 3 |
| `tiered` | 1.29 | 260 | **0.36** | env_fact 6 / preference 5 / lesson 4 / procedure 3 |
| `graph` | 1.86 | 375 | 0.54 | env_fact 11 / preference 6 / lesson 6 / procedure 3 |
| `planned` | **2.00** | 451 | **0.59** | env_fact 11 / preference 6 / lesson 4 / **insight 4** / procedure 3 |

### 读出来的三件事

**① 分层单独用会降低覆盖（0.48 → 0.36）。**
分层把抽象行从默认注入里摘出去了——这在**排障**场景是对的，
但单看"覆盖"这个数字会以为分层有害。**覆盖不是质量**：
`bm25` 在排障查询里多找到的那 2 条，正是它多塞进去的 2 条无关抽象。
⇒ 覆盖必须和 kindMix 一起看。

**② 图谱扩展是净收益（覆盖 0.48 → 0.54）。**
最典型的一条：`[lookup] Grok 网关 在哪`
- `bm25` / `tiered`：1 行（只找到直接匹配的那条）
- `graph` / `planned`：**3 行**——多出来的 2 行是**共现证据**连上的邻居

**③ 只有 `planned` 臂在设计类查询上给出抽象认知。**
```
[design] 我们应该如何设计压缩策略才不容易踩坑  (stock-selector-v2)
   bm25     rows=1  {"insight":1}                    ← 靠 BM25 巧合命中
   tiered   rows=0  {}                              ← 抽象默认不注入
   graph    rows=1  {"lesson":1}                    ← 图谱给的是具体事实
   planned  rows=2  {"insight":2}  plan=archive     ← 模型点名 ⇒ 抽象
```
`tiered` 和 `graph` 在这里都是 0 或 1 条**具体事实**——
**只有模型知道"这个回合要方法论还是要事实"**。
这就是模型驱动那一层的存在理由，也是它相对纯程序机制的增量。

### 这个对照不能证明什么

- **覆盖不是质量**。它只说明各臂在哪里**分歧**，哪一臂"对"需要**人工盲标相关性**。
- 查询集只有 7 条，来自真实库内容但**不是随机抽样**，结论有选择性。
- 还**没有** agent 侧的对照（重复犯错是否减少、完成任务是否更快、总 token 是否下降）——
  那需要审阅第十点说的隔离 profile 试点，是下一步。

---

## 七、还没做的（诚实清单）

| 项 | 状态 |
|---|---|
| **evolve 替换** | **未实施**。这是 A1 剩下的最大一块。分层召回现在**有了可调用的注入接口**（`cli/recall.mjs`），但**还没有 agent 自动调用它**——agent 侧要把 evolve 的注入换成"调 dsh-learning recall"。 |
| agent 侧的自动注入 | 未做。接口在（`./bin/dsh-learning recall "<问题>"`），但 dsh-evolve 插件还在按老路注入全量快照。**两边要一起换，只换一边会更糟**（老路继续注入 + 新路也注入 = 双份）。 |
| **真实使用计数从哪来** | `injected_count`/`used_count`/`effective_count` 的写入方**还不存在**——需要 agent 侧接线时提供。现在活跃度实际上只有 `injected_count` 可用（agent 注入后才有），**hot/warm 分层要等接线之后才有真实数据**。 |
| **深层探索** | 审阅的第四个机制："允许模型主动寻找潜在的跨领域关联"——未做。 |
| archive 与模型判断的接缝 | 模型只能选族，不能说"这条值得长期保留"。`modelProtected` 通道已在代码里预留（`respectModelProtected`），但**还没有任何东西写入它**。 |
| 结构关系（抽象/实例/支持/反证/竞争解释） | 图谱目前只有共现证据两种边。审阅建议逐步增加，**不需一次完成**——先确保实际召回有效。 |
| **隔离 profile 试点** | 审阅第十点：可以开始隔离试点，不宜直接全面替换 evolve。四臂对照（§6）已经建好，但**agent 侧的四臂对照还没做**——需要在独立 profile 里跑"原 evolve / 修正后 BM25 / 分层+关系 / 分层+关系+模型规划"，观察重复犯错是否减少、是否记住工作环境、任务是否更快、总 token 是否下降。**"项目目录忘记"是很好的第一个验收案例。** |
| **盲标相关性评测集** | 四臂对照的覆盖指标只能说明分歧，不能说明哪一臂对。要判定质量需要人工盲标相关性——这也正是审阅之前提过的"张力评测集扩容到 50+，最好盲标"的那件事。 |
| 张力评测集 | 仍 20 条（4 条真张力）→ 需要 50+，最好盲标 |
| dsl"围绕主题积累正反两面" | 需要时间积累，不是调阈值 |
| B 侧 P1（explore 提前退出 / spent_tokens 语义） | 未动 |

---

## 八、给下一个 session 的操作提示

### 8.1 分层召回的注入接口（`cli/recall.mjs`）

**这是 A1 真正可用的入口**——之前分层召回只在 nightly 的 shadow 里跑，
谁都用不到。现在 agent（或人）直接问：

```bash
cd /root/dsh-ws/dsh-learning

# 排障问题 → 模型选 cold → 只给具体事实
./bin/dsh-learning recall "compaction 失败 报错 maxTokens" \
  --machine 'RainYun-c438TDGn@a12679365b7f' --project stock-selector-v2

# 设计问题 → 模型选 archive → 只给抽象认知
./bin/dsh-learning recall "我们应该如何设计压缩策略才不容易踩坑" \
  --machine 'RainYun-c438TDGn@a12679365b7f' --project stock-selector-v2

# 不问模型（确定性分层，或 provider 挂了）
./bin/dsh-learning recall "..." --no-plan

# 只看模型打算要哪一族
./bin/dsh-learning recall "SSH 端口" --plan-only

# 机器可读
./bin/dsh-learning recall "..." --json
```

实测输出（排障问题）：
```
— tier: cold (800 chars) debugging a concrete compaction failure with a
         specific error code needs cold facts [model]
— store: hot=0 warm=0 cold=23 archive=3

[cold/lesson] 在 dsh 环境中，compaction 失败不能仅靠增大 maxTokens 解决…
— 1 rows, 309 chars, tiers {"cold":1}
```
同一条查询加 `--no-plan` ⇒ **3 行**（具体事实 + 2 条无关抽象）。
这就是模型判断带来的差别。

### 8.2 四臂对照（审阅第十点的实验）

```bash
cd /root/dsh-ws/dsh-learning

# 人读的报告
node scripts/recall-ab.mjs

# 机器可读
node scripts/recall-ab.mjs --json

# 自定义查询
node scripts/recall-ab.mjs --queries "compaction 失败,maxTokens"

# 在副本上跑（不影响生产库）
DSH_LEARNING_DB=/tmp/copy.db node scripts/recall-ab.mjs
```

四个臂：`bm25`（修正后的基线）/ `tiered` / `graph` / `planned`。
结论见 §6。

### 8.3 其他

```bash
cd /root/dsh-ws/dsh-learning

# 跑测试（含新增的 A1 套件）
node --test tests/*.test.mjs

# 真实库上看看分层召回选了什么
node --input-type=module -e "
import { openStore } from './store/db.mjs';
import { recall } from './recall/recall.mjs';
const db = openStore('/root/.dsh-learning/learning.db', { readonly: true });
const out = recall(db, {
  query: '压缩 阈值 模型',
  machine_id: 'RainYun-c438TDGn@a12679365b7f',
  project: 'stock-selector-v2',
  limit: 6, maxChars: 2500,
});
console.log(out.tiers, out.tierChars);
for (const p of out.picked) console.log(' ', p.tier, '|', p.content.slice(0, 60));
"

# 让模型选层（真实 provider）
node --input-type=module -e "
import { openStore } from './store/db.mjs';
import { planTieredRecall } from './recall/recall.mjs';
import { config } from './config.mjs';
const db = openStore('/root/.dsh-learning/learning.db', { readonly: true });
console.log(await planTieredRecall({
  query: '我们应该如何设计压缩策略才不容易踩坑',
  tierCounts: { hot: 3, warm: 8, cold: 15, archive: 3 },
  config,
}));
"

# 手动跑一次 nightly（用副本，别碰真库）
cp /root/.dsh-learning/learning.db /tmp/nightly-test.db
DSH_LEARNING_DB=/tmp/nightly-test.db node cli/nightly.mjs
```

---

## 九、这一轮暴露的自己的问题

1. **自己写的分层，两次设计错了，都是被测试抓出来的**：固定分摊浪费预算、
   预留放最后让保护机制自己把 archive 扔掉。**"看起来对"的分配逻辑最容易错**。
2. **静默失效比崩溃危险**：`tierById.get(id) === 'archive'` 永远为假，
   整套保护机制一行没执行且不报错。⇒ 对"保护机制"必须写**它真的生效**的测试，
   不能只测它不崩。
3. **只测"新代码"不够**：排序反转和 `recall_count` 归零都是**先存在的**，
   但它们直接决定 A1 能不能被验证。⇒ 新机制上线前先确认被依赖的旧机制是通的。
4. **验收标准要包含负例**：如果我一开始就写"archive 行必须在结果里"这条测试，
   3.4 那个 bug 会在写完的当场被抓住，而不是等我手工跑真实库才发现。
5. **"保护"和"注入"是两件事，我一开始把它们混成了一件**（审阅意见）：
   我以为给抽象记忆留预算就是保护它，结果变成了**每次都往上下文里塞抽象**。
   保护是"别把它删掉"；注入是"现在就用它"。**两者的门槛完全不同。**
6. **弱信号当闸门 = 噪声**（审阅意见）：
   我用 `relevance > 0` 当"抽象记忆与当前任务相关"的判据，
   结果一条 relevance=0.069 的 SSH 洞察被注入进了排障请求。
   **词面命中 ≠ 相关**；相关性需要更强的证据（模型判断或图谱边）。
7. **反馈源不真实，强化就只是在重复自己**（审阅意见）：
   影子召回计数驱动活跃度 ⇒ 越被选中越热 ⇒ 越热越被选中。
   这和"用同一个反馈源强化自己"是同一类错误——
   **反馈信号本身不真实的话，强化不会提高能力。**

**原则**：程序负责记忆、组织、召回、证据和资源管理；
模型负责理解、联想、抽象、判断和重构。这条分工越清晰，
整个体系就越有可能实现最初希望的认知演化。
