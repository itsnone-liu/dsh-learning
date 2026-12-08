# 认知结构层（第 0/1 步，2026-12-07）

> 把记忆从**扁平结构**变成**有关系的结构**——这是"认知重构"能不能做的前提。
> 依据讨论：类比/概念重构是认知发展的非线性路径；但"体系性矛盾"必须**有地方表达**，
> 否则只能靠扫 5864 条 episode 去猜。

## 为什么要做

实测（改造前）：92 条认知之间**零关系**（`related` 字段 0 条非空），
`cognition` 表只有 `evidence_refs → episode` 一个方向。
"这个体系有什么矛盾"这个问题，**在数据层就问不出来**。

## 做了什么

### 第 0 步：把"抽象程度"和"来源"拆成两个维度

原来 `kind` 一个字段同时表达两件事（`insight` 是程度、`lesson` 是类型），
导致无法表达"这是一条来自类比的 insight"。

| 维度 | 取值 | 含义 |
|---|---|---|
| `kind` | fact/experience/insight/**methodology**/**framework**/... | 认知的**内容类型** |
| `origin` | `induction` / `analogy` / `external` | 认知的**来源** |
| `status` | candidate/active/retired | 验证状态（不变） |

`origin` 是"假设和概念的生成应该尽量开放，证据和结论的验证应该保持严格"
这条原则在代码里的落点：

- `origin=induction` → 走现有严格闸门（只许引用经历）
- `origin=analogy` → 生成期允许跨领域借用，但落库前必须过"新问题可检验"判据

### `framework` 与 `methodology` 并列（不是更高一层）

| kind | 来源 | 门槛 |
|---|---|---|
| `methodology` | **归纳**（跨经历关联 + 验证） | 3+ session 或 2+ 项目 |
| `framework` | **类比/概念重构**（跨领域借用 + 结构映射） | 必须推出当前体系推不出的、且可检验的新问题 |

两者**不能互相替代**：一个类比借来的框架，即使在我们自己的经历里出现过很多次，
也可能是**套错的**——它解释得了旧问题，不代表它能推出新问题。

**当前 `framework` 只能进 candidate**（`curate.mjs` 的 `framework_pending_validation`）：
"能推出可检验新问题"目前**无法自动判定**——需要人（人或模型）判断
"这个问题是不是当前体系推不出的"。这条保守是有意的：框架是"看起来深刻但没用"的高发区。

### 第 1 步：关系层（关系是一等节点）

```
cognition_rel(
  id, src_id, dst_id, relation,     -- supports | tensions | supersedes | analogy_of
  weight,                            -- 扎根度（见下）
  basis, note,                       -- 凭什么建立这条关系 + 人话说明
  found_at, found_by,                -- 关系自身的生命周期
  resolved_at, resolution,           -- 张力何时消解、怎么消解
  valid_from, valid_to               -- 双时态：关系本身也会过期
) WITHOUT ROWID
```

**为什么关系要存成节点而不是三元组**：张力需要挂元数据——谁在什么时候发现的、
凭什么、后来消解了没有。三元组装不下这些。

**借鉴**（调研于 2026-12-07）：
- [Veritas](https://pypi.org/project/veritas-tms/0.11.1/)：entrenchment 排序、
  JTMS 依赖传播、索引化矛盾检索、append-only 审计
- [ARIADNE](https://zenodo.org/records/18506521)：Edge-as-node、双时态边、信任梯度晋升

### 扎根度（entrenchment）：不是拍脑袋的分数

由四个**可核验**的量算出：

| 分量 | 含义 | 权重 |
|---|---|---|
| `corroborations` | **独立佐证数**（不同 session，不同 episode） | 0~0.5（对数） |
| `reliability` | 证据 episode 的 outcome 分布 | 0~0.2 |
| `confidence` | 模型自己的置信度 | 0~0.2 |
| `recency` | 新近度（**只在同主题内**比） | 0~0.1 |

目的是让"强认知不能被弱认知污染"成为**算出来的**结论，而不是约定。

⚠️ 独立佐证数用的是**独立 session 数**，不是轮数——审阅指出的问题：
"同一批历史数据跑三遍"不是三次独立佐证。

### 引用解析器（`learner/refs.mjs`）

这是第 1 步的副产品，但比关系层本身更重要——**它修的是审阅指出的"引用真实性"问题**。

库里两种引用格式并存：
- `sessionId:seq`（158 条，观测器产生）
- `sessionId#tN`（26 条，研究者产生）

而 `episode` 表**没有 seq 列**（seq 在 attempts JSON 里），所以按 episode_id 直接匹配时，
`session:seq` 全部落空——**扎根度算出来 corroborations=0、reliability=0.3，全是假数**。

正确做法是**区间定位**：episode 按 turn 顺序覆盖连续的事件序号区间，
`[min, max]` 相邻构成不重叠的覆盖链，落在哪个区间就是哪个 episode。
**这是区间定位不是精确匹配**，语义仍然准确（该事件确实属于那个 turn）。

实测：修复前 51/184 可解析 → 修复后 **184/184**。

## 性能（4 核 / 7GB 的小机器上实测）

SQLite 上 10 万节点 + 30 万边：

| 方案 | 单节点查询 | 张力聚集查询 |
|---|---|---|
| 朴素单列索引 | **34 ms** ❌ | 0.08 ms |
| **复合索引 `(relation,src)` + `WITHOUT ROWID`** | **0.01 ms** ✅ | 26 ms |

**2400 倍差距**。真实规模（92 认知）下：
entrenchment 0.11ms / relationsOf 0.09ms / tensionClusters 0.21ms。

不需要图数据库，但索引设计是关键。

## 数据形态

```sql
-- 认知
SELECT id, kind, origin, status, confidence FROM cognition;

-- 认知之间的关系
SELECT src_id, dst_id, relation, weight, note FROM cognition_rel
WHERE relation='tensions' AND resolved_at IS NULL;

-- 重构候选信号：张力聚集
SELECT src_id AS cognition_id, COUNT(*) FROM cognition_rel
WHERE relation='tensions' AND resolved_at IS NULL
GROUP BY src_id HAVING COUNT(*)>=2;
```

## 迁移

`scripts/migrate-cognition-structure.mjs`（`--dry-run` 可预览）：
1. `cognition` 加 `origin` 列（旧行默认 `induction`）
2. 建 `cognition_rel` 表
3. 回填 `origin`：只标**有明确外部借用迹象**的认知，判不准的留 `induction`

当前库里 92 条全是 `induction`、0 条 `analogy`——符合预期（还没有类比产生的认知）。

## 尚未实现

- **张力由谁建立**：现在只能手工 `addRelation`。计划是让**归纳过程顺带产出**
  （模型抽象时若发现两条认知对不上，报告而不是抹平）。
- **认知重构触发器**：从张力聚集里出候选信号，交给**模型判断**是否值得重构。
- **framework 的自动判定**："能推出可检验新问题"目前靠人工。
- **依赖传播**（JTMS）：撤回前提会级联撤回推论——Veritas 有成熟实现可借鉴。
