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
每条认知都引用 `session:seq` 形式的证据；**引用同一个 episode 的两条认知，
讲的是同一个时刻**。这是可验证的关系，而且已经在 schema 里。

真实库实测：36 条 active → 55 个不同证据 ref → **7 个被多条认知共享的 ref 组
→ 36 条里有 15 条参与至少一个共现组**，4 条边。例如：

```
cog_556a7518c4dd <-> cog_91469ebdf19b   shared: bd9ce7e2-…（章节体例 ↔ 教材章节写作流程）
cog_c9aef33b2fd6 <-> cog_f3740a4ebd93   shared: 55e7b15f-…
```

这个关系叫 `co_evidence`——它是**检索关系，不是真理关系**，
只说明"这两条是从同一时刻学到的"。它是**按需从 evidence_refs 算出来的**，
不落库 ⇒ 不会过期，不需要迁移。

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

---

## 四、当前状态（实测）

### 4.1 仓库

| 仓库 | 提交 | 测试 |
|---|---|---|
| dsh-learning | 见 git log | **147 passed / 0 fail**（原 118 + 新增 29） |

### 4.2 真实库实测

| 指标 | 值 |
|---|---|
| active 认知 | 36 |
| kind 分布 | env_fact 16 / lesson 8 / preference 5 / procedure 4 / **insight 3** |
| archive 层（抽象） | 3 条 insight |
| 共现证据图 | 4 条边，涉及 8 条认知 |
| 参与共现的 active 行 | 15 / 36 |

### 4.3 nightly 新增输出

```json
"shadowRecall": {
  "candidates": 20,
  "withHits": 20,
  "plansFromModel": 20,     // 模型的层规划有多少条真的来自 provider
  "tierMix": { "cold": 12, "archive": 8 }
}
```

`tierMix` 是"分层真的在起作用"的可观测信号——以前没有任何东西能证明它有效果。

---

## 五、还没做的（诚实清单）

| 项 | 状态 |
|---|---|
| **evolve 替换** | **未实施**。分层召回现在只在 dsh-learning 内部（shadow 模式）跑，**没有注入到真实 agent**。这是 A1 剩下的最大一块。 |
| 真正注入 agent | 未做。需要一个从 dsh-learning 到 agent 的注入通道。 |
| archive 与模型判断的接缝 | 模型只能选层，不能说"这条值得长期保留"。`modelProtected` 通道已在代码里预留（`respectModelProtected`），但**还没有任何东西写入它**。 |
| 张力评测集 | 仍 20 条（4 条真张力）→ 需要 50+，最好盲标 |
| dsl"围绕主题积累正反两面" | 需要时间积累，不是调阈值 |
| B 侧 P1（explore 提前退出 / spent_tokens 语义） | 未动 |

---

## 六、给下一个 session 的操作提示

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

## 七、这一轮暴露的自己的问题

1. **自己写的分层，两次设计错了，都是被测试抓出来的**：固定分摊浪费预算、
   预留放最后让保护机制自己把 archive 扔掉。**"看起来对"的分配逻辑最容易错**。
2. **静默失效比崩溃危险**：`tierById.get(id) === 'archive'` 永远为假，
   整套保护机制一行没执行且不报错。⇒ 对"保护机制"必须写**它真的生效**的测试，
   不能只测它不崩。
3. **只测"新代码"不够**：排序反转和 `recall_count` 归零都是**先存在的**，
   但它们直接决定 A1 能不能被验证。⇒ 新机制上线前先确认被依赖的旧机制是通的。
4. **验收标准要包含负例**：如果我一开始就写"archive 行必须在结果里"这条测试，
   3.4 那个 bug 会在写完的当场被抓住，而不是等我手工跑真实库才发现。

**原则**：程序负责记忆、组织、召回、证据和资源管理；
模型负责理解、联想、抽象、判断和重构。这条分工越清晰，
整个体系就越有可能实现最初希望的认知演化。
