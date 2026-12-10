# 认知生命周期：冷却 ≠ 失效（2026-12-10 晚）

**用户的要求**：

> 「长期则应当将低频冷却与认知失效区分开：
> 长期未使用 → 降低活跃度 / 内容重复 → 合并、归纳 / 认识过时 → 标记失效 /
> 被新证据否定 → 修订或退役 / 当前不相关 → 退出工作记忆。
> **不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回。**」

---

## 一、核心设计：五种情况里**只有两种该动库**

| 情况        | 正确处理    | lifecycle      | status 变？ | 还能召回？ |
|------------|-----------|----------------|-------------|-----------|
| 长期未使用   | 降低活跃度  | `cooling`      | ✘           | ✔（落 cold）|
| 内容重复     | 合并、归纳  | `duplicate`    | 合并时 → retired | 合并后 ✔ |
| 认识过时     | 标记失效    | `stale`        | → retired   | ✘ |
| 被新证据否定 | 修订或退役  | `superseded`   | → retired 或被修订 | ✘ |
| 当前不相关   | 退出工作记忆 | `current`（不变）| ✘         | ✔（靠召回筛选）|

⇒ **只有 stale / superseded 动 status。**
"未使用"和"不相关"都不该让仍然成立的认知变得无法召回。

**关键机制**：`cooling` **不改 status** —— 因为 `recall` 只查
`status='active'`。改了 status 就等于"无法召回"。

降活跃度体现在**分层**上：cooling 的行因 idle 落到 cold 层，
需要更多相关性才能被选中。

---

## 二、`enforceCapacity` 重写

### 旧版（按 confidence 排序退役）

```sql
ORDER BY confidence ASC, COALESCE(last_recalled_at, 0) ASC, created_at ASC
```

⇒ **仍然成立但 confidence 低的认知被优先退役**。
那正是用户说的"仅仅因为容量不足，就让仍然成立的认知变得无法正常召回"。

### 新版（四步）

1. **冷却** —— 长期未使用 ⇒ `lifecycle='cooling'`，**不改 status**
2. **退役已判定失效的** —— `stale` / `superseded`
3. **仍超预算 ⇒ 退役最不活跃的**（非抽象优先），理由记 `capacity`
4. **抽象 kind 最后才动**，理由记 `capacity_abstract_last_resort`

⇒ **退役原因可分辨**：
- `capacity` —— 仍然成立，只是因为容量不足让位
- `capacity_invalid` —— 已判定失效（过时/被否定）

---

## 三、`REFINE` 之前**根本没有实现**

`REFINE` 是研究循环的合法结论类型（`learner/parse.mjs` 的注释里写着），
但**代码里没有任何处理** ⇒ 它落到一般分支，被当成**一条新的 insight** 存进去。

⇒ 结果：库里同时有"旧的说法"和"新的说法"，**互相矛盾**，
而旧的那条**仍然是 active** —— 模型会同时看到两个互斥的断言。

**现在**（`applyConclusion`）：

1. 旧的那条标记 `lifecycle='superseded'`（**不立即退役** —— 决策要可审计）
2. 新的内容**走正常闸门**存成新认知（仍是 candidate）
3. 新认知记 `supersedes` = 旧的那条 ⇒ 关系可追溯

模型没给 `target` ⇒ 退化成普通新认知，但留下 `refine_without_target` 的痕迹。

**提示词也补了 REFINE 的用法**（之前只教 NEW_COGMENT/METHODOLOGY/FRAMEWORK）。

---

## 四、顺带修的两个真问题

### 4.1 迁移记忆的 idle 恒为 0

`reimport-evolve.mjs` 没写 `last_used_at` ⇒ 它落到 `updated_at`（= 现在）
⇒ **冷却判定永远不触发** ⇒ "低频冷却"这个状态形同虚设。

**实测**：修了之后 idle 从"0-7 天"变成"中位 7 天、最大 91 天"，
202 条超 30 天、97 条超 60 天。

### 4.2 迁移来的认知误受抽象保护

evolve 的 `decision`/`todo`/`preference`/`note` 映射成 `insight`
（体系 A 里 `insight` ∈ `ABSTRACT_KINDS` ⇒ 受容量保护），
但它们**不是**"重新推导代价高的抽象" —— 一条项目决策的重新推导代价很低。

**现在按原始 evolve 类型判**：
- `lesson` / `fact` ⇒ 算抽象（保护）
- `decision` / `todo` / `preference` / `note` ⇒ **不保护**

**实测**：抽象 last_resort 从 105 条降到 **54 条**。

---

## 五、新增 API（`learner/lifecycle.mjs`）

```js
markLifecycle(db, id, 'stale', { reason })        // 标记失效（默认退役）
markLifecycle(db, id, 'cooling', { reason })      // 降活跃度（**不退役**）
markSuperseded(db, oldId, newId, { reason })      // 新的取代旧的
lifecycleCounts(db)                                // 分布（给 nightly 报告）
```

**约束**：`TERMINAL_LIFECYCLES = ['stale', 'superseded']` ——
只有这两种允许动 status。这是模块级的硬保证，不是调用方的自觉。

---

## 六、部署与验证

### 处暑（生产）

```
退役 0 条 | 冷却 97 条 | 超出 0
生命周期: { unknown: 450, cooling: 97, ... }
```

**关键验证**：冷却的 38 条 active **全部仍可被召回** ✔
（逐条用其内容关键词查询，命中 5/5）。

### 三台机器的容量余量（都不会误伤）

| 机器 | active | 上限 | 会退役？ |
|---|---|---|---|
| 处暑 | 546 | 700 | **0** |
| 小白马 | 46 | 300 | **0** |
| 芒种 | 11 | 300 | **0** |

---

## 七、测试

**dsl 313 passed**（301 → +12）

新增 `tests/lifecycle.test.mjs`，12 项：
- 冷却不改 status、且**仍可被召回**（用户那句要求的直接断言）
- 退役原因可分辨（`capacity` vs `capacity_invalid`）
- `stale` / `superseded` 会退役，`current` / `duplicate` 不会
- `REFINE` 修订旧认知（旧标记失效 + 新的记 supersedes）
- `REFINE` 无 target ⇒ 不假装是修订，但留痕
- 迁移来的 decision/todo 不享受抽象保护

---

## 八、留给观察阶段的观测点

现在这些量在 nightly 的输出里都可见：

```json
"capacity": { "retired": 0, "cooled": 97, "overBy": 0 },
"lifecycle": { "unknown": 450, "current": 0, "cooling": 97,
                "duplicate": 0, "stale": 0, "superseded": 0 }
```

**观察什么**（不是考核指标，是诊断信号）：

- `cooling` 持续增长而 `current` 不涨 ⇒ 记忆在积累但没被用
- `stale` / `superseded` 出现 ⇒ 修订机制真的在跑（之前恒为 0）
- `retired > 0` ⇒ 容量真的到了压力点（处暑上限 700，余量 154）
- `REFINE` 的 `research:refine` stage 事件 ⇒ 修订路径被走到了
