# 第 5 轮评审落实（2026-12-10 晚）

用户提了三组意见：**P0 两条**（处暑容量、三台机器 evolve）、
**评审第 5 条**（迁移保真）、**评审第 6 条**（两个生命周期问题）。
全部核实后修完 —— 且**第 5、6 条的判断都成立**。

---

## 一、P0-1：处暑容量 —— 已被外部 agent 处理，但我确认了数字

外部 agent 在 17:03（切换前 46 分钟）就配好了：

```
# /root/.dsh/learning.env
DSH_LEARNING_ACTIVE_MAX=700
DSH_LEARNING_ACTIVE_CHARS=420000
```

| | 条数 | 字符 |
|---|---|---|
| 当前 active | 546 | 359K |
| 上限（已配） | 700 | 420K |
| **余量** | **154** | **61K** |
| 默认上限（未配） | 300 | 120K |
| **若用默认会退役** | **246 条** | **239K** |

⇒ 用户的担心**成立**（默认会退役 246 条），但**已经处理了**。

## 二、P0-2：evolve 是否真的停了 —— 发现一个**跨三台机器的坑**

### 2.1 `disabled: true` 对带 `config:` 的 override **无效**

DSH 的判定（`dsh-app-boot/lib/index.js`）：

```js
if (row.config === void 0 && row.group !== true && (row.disabled === true || ...)) continue;
```

**`config` 存在时 `disabled` 被忽略。**

### 2.2 三台机器的实测结果

| 机器 | profile | 修前 | 修后 |
|---|---|---|---|
| 处暑 | feishu | ❌ 带 config ⇒ 无效 | ✅ 从 bundles 移除 |
| **小白马** | **feishu** | ❌ 带 config ⇒ 无效 | ✅ 从 bundles 移除 |
| **芒种** | **feishu** | ❌ 带 config ⇒ 无效 | ✅ 从 bundles 移除 |
| 小白马 | ci / pilot-a1 / pilot-none | ✅ 无 config ⇒ 生效 | 不变 |
| 小白马 | pilot-evolve | ✅ **保留 evolve（对照组）** | 不变 |
| 芒种 | headless / web / grok-test | ✅ 本来就没有 | 不变 |

> **判据**：**光看配置文件里有没有 `disabled` 不够** ——
> 要看那个 override 有没有 `config:`。

### 2.3 附带发现：悬空的 override 会报错

从 bundles 移除 evolve 后，profile 里的 `- id: evolve` override 变成悬空 ⇒
DSH 报 `patch: entry "evolve" not found` ⇒ **一并删除**。

### 2.4 检测陷阱（我踩了两次）

用 `grep 'dsh-evolve'` 检测注入 ⇒ 会把**我自己命令行里的字符串**算进去
（我正在跑 `grep dsh-evolve`）⇒ 误判成"evolve 还在注入 31 次"。

**正确做法**：只看 `type == 'user/message'` 且 `source.kind` 精确匹配。
`scripts/check-system-a.js` 按这个方式实现。

---

## 三、评审第 5 条：迁移保真 —— 用户的判断成立

> 「迁移首先应该做到不丢失信息，而不是一次性完成认知升级。」

### 3.1 scope：193 条 project 级决策被提升成了全局

原实现一律转 user 级（"evolve 没 machine_id，转 user 才不被 decideAccess 挡住"）。
但那把 **193 条 project 级记忆**变成全局可见 —— 含 stock-selector-v2 的 103 条。

**修正后**：

| | 修正前 | 修正后 | evolve 原分布 |
|---|---|---|---|
| project 级 | 0 | **193** | 193 ✓ |
| user 级 | 507 | **314** | 314 ✓ |

**精确还原。**

### 3.2 ⚠️ 修的过程中发现另一个缺陷

project 级的 `machine_id` 为 null ⇒ `scopeVisible` 的 project 分支
要求 machine 相等 ⇒ **193 条永远召不到**（导入了却用不了）。

⇒ 默认用**本机** machineId（evolve 的记录本就是单机的）。

### 3.3 kind：决策不该冒充方法论

| evolve | 原映射 | 现映射 | 理由 |
|---|---|---|---|
| fact | env_fact | env_fact | ✓ |
| lesson | lesson | lesson | ✓ |
| **decision** | **methodology** | **insight** | 一项决策**不必然**是方法论 |
| todo | insight | insight | 仍是失真（未改，见下） |
| preference | insight | insight | 偏好不是认识 |
| note | insight | insight | ✓ |

⇒ **原类型不丢**：写进 `evidence_refs` 的 `evolve:<kind>` 标记（507/507 条）。

### 3.4 confidence：重要 ≠ 可信

改成**按类型给基线**（fact 0.5 / lesson 0.5 / decision 0.4 / preference 0.4 /
todo 0.3 / note 0.3），`importance` 只作 ±0.1 微调。

⇒ 导入时**不声称**它可信；todo 类的低 confidence ⇒ 容量压力下先被淘汰。

### 3.5 used_count：被访问 ≠ 被运用

| | 原 | 现 |
|---|---|---|
| used_count | accessCount（被检索到） | **injectionCount**（真的注入给模型看过） |
| injected_count | injectionCount | accessCount |

---

## 四、评审第 6 条：两个生命周期问题 —— 都成立

### 4.1 归属项目 ≠ 取材范围

nightly 只传 `machine_id` ⇒ `project` = null ⇒
- 材料按 `focusProjects`（机会事件的焦点项目）选 ✓
- 但认知落成 **machine 级** ✘

⇒ **为 A 项目回顾出来的认识，跑到了全局。**

**修法**：新增 `owningProject`（焦点项目优先），给
`persistReflection` / `persistFramework` 用。
**不改** `project` —— 它限定取材范围，是有意设计的 focusProjects 机制。

### 4.2 重构路径漏了线索关联

普通 research 路径早就有（`updateNoteStatus(..., 'merged', {merged_into})`），
**重构路径漏了** ⇒ 线索停在 `pending` ⇒ 普通 Researcher **重复研究同一问题**。

⇒ 研究成功后：线索标记 `merged` + `merged_into` 指向产出的框架。

---

## 五、存量修正（新增 CLI）

`cli/import-evolve.mjs` 修了映射，但**导入是幂等的** ⇒ 已导入的 507 条
**不会自动更新**。

新增 **`cli/reimport-evolve.mjs`**：就地修正（只动 `mig_*` 前缀的行，
体系 A 自己的认知不受影响）。

处暑生产库已修正（备份 `/root/dsh-ws/backup/pre-reimport-*.db`）：

| 项 | 修正前 | 修正后 |
|---|---|---|
| scope | user 507 | **project 193 / user 314** |
| kind | decision→methodology 等 | decision→insight 等（218 条） |
| confidence | 一律按 importance | 按类型基线（507 条） |
| 计数 | accessCount→used_count | injectionCount→used_count（406 条） |
| 原类型标记 | 0 条 | **507/507** |

---

## 六、已知未改（需要单独判断的）

### 6.1 跨项目可见性（**既有设计，不是迁移引入的**）

`decideAccess` 允许 `lesson/insight/methodology` 跨项目读 ——
体系 A **原有 94 条 project 级认知**同样如此。

迁移把这个风险**放大**了（193 条项目决策进来）⇒ 值得后续单独评估：
是给 project 级加"跨项目需谨慎"的排序降权，还是保持现状。

### 6.2 todo → insight 的失真

仍未改：未完成的待办被当成"已形成的认知"。
⇒ 用户说"不重新人工整理 507 条"，所以先保留原类型标记，
等常规学习循环逐步优化。

### 6.3 `enforceCapacity` 的退役判据

用户第二层批评**成立**：它按 `confidence ASC` + idle 退役，
**不是按"过时"**。用户的表：

| 情况 | 正确处理 |
|---|---|
| 长期未使用 | 降低活跃度 |
| 内容重复 | 合并、归纳 |
| 认识过时 | 标记失效 |
| 被新证据否定 | 修订或退役 |
| 当前不相关 | 退出工作记忆 |

⇒ "不要仅仅因为容量不足，就让仍然成立的认知变得无法正常召回" ——
这是**下一个阶段最该改的**（不在本轮范围）。

---

## 七、状态

| 仓库 | HEAD | 测试 |
|---|---|---|
| dsh-learning | `71c27ec` | **301 passed**（+3） |
| dsh-feishu | `19e0d0a` | 137 passed |
| cognitive-investor | `e9ca948` | — |

**新增脚本**：`cli/reimport-evolve.mjs`、`scripts/check-system-a.js`、
`scripts/check-evolve-stopped.mjs`
