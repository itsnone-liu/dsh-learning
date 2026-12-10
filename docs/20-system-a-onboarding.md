# 体系 A 接入：MINGT（CI 宿主）已接入（2026-12-10）

**用户决策**（2026-12-10）：
> 高频工作 agent 的接入用芒果机器的 dsh，配置和处暑基本一样，如果有不同按需要调整，
> 目前已无工作进程可以结束，在小白马机器上完成几个小问题的处理后做芒果机器的完整体系 A 接入，
> 可以替换 evolve。

---

## 一、这一轮做了什么

| 工作 | 状态 |
|---|---|
| §5-1 反思与重构产生两条重复框架 | ✅ 修 |
| §5-2 重构未继承反思的研究意图 | ✅ 修 |
| §5-3 `persistFramework` 绕过标准写入路径 + 作用域错 | ✅ 修 |
| §5-4 项目作用域：明确身份而非字符串包含匹配 | ✅ 修 |
| §5-5 校验失败未置 `outcome=invalid` | ✅ 修 |
| 小白马（CI 宿主）接入体系 A | ✅ 已接入并实测注入生效 |
| 芒果机器接入 | ⛔ **缺 SSH 凭据**（见第五节） |

---

## 二、§5 的五个源码问题

### 2.1 重复框架（§5-1）

原来：`persistReflection` 先存框架 → `runReconstructionResearch` 又存一个
⇒ 同一次认知探索产生**两条相互重复甚至矛盾的候选认识**。

现在：
- `needs_research !== false` ⇒ **只存问题和初步线索**（`clue_pending_research`），
  让研究循环产出正式框架；
- `needs_research === false`（模型说已经够了）⇒ 直接存框架；
- 研究否定了最初想法 ⇒ 那条线索就是**认知演化历史**。

实测：`action: clue_pending_research`，cognition 0 条、线索 1 条。

### 2.2 意图丢失（§5-2）

重构模块的提示词第一段是"现在有一个关键问题要你判断"——如果那个问题是空的，
模型只能自己再找一个，于是它可能找到**另一个**问题，产出与反思结论无关的框架。

现在 `reconFacts.intent` 继承：现实问题 / 初步方向 / 借自哪里 / 要检验的新问题 / 初步认识。

### 2.3 绕过标准写入路径（§5-3）★ 真缺陷

`persistFramework` 用**裸 INSERT** ⇒ 绕过了 `insertCognition` 里的 `indexCognition`
⇒ **FTS 索引里没有这条框架** ⇒ **它永远搜不到**（存了等于没存）。

这正是用户提的"以前遇到过绕过标准写入接口导致 FTS 索引失效"。

现在走 `applyCandidate`（标准闸门路径）。实测：放宽 status 后能搜到。

另外：
- 证据来源有两处（调用方给的 `evidenceRefs` + **模型自己声明的** `proposal.evidence`），
  原来只读前者；
- 研究循环现在**留痕**（`recordTrail`），并收集它实际查到的 episode id ——
  原来研究循环**什么都不记**，它的工具调用和找到的 id 全丢了。

### 2.4 项目身份（§5-4）

原来用**字符串包含匹配**："g1" 与 "g1-textbook" 能互认（对），
但 "foo" 与 "foobar" 也会互认（**错** —— 可能是完全不同的项目）。

现在用**别名表**（`project_alias` 表 + `cli/project.mjs`）：
别名 → 规范名，精确匹配。未登记的名字退回自身（`known: false`）。

### 2.5 invalid 不算完成（§5-5）

原来校验失败时 `stats.outcome` 还是模型说的那个（`reconstruct`/`gap`/…）
⇒ CLI 的"invalid 不算完成"排除**永远不触发**
⇒ 一次没通过校验的反思被当成完成 ⇒ 间隔推进了 ⇒ **反思机会被标记成已处理** ⇒ 下周不再试。

现在 `stats.outcome = 'invalid'`。

---

## 三、MINGT（CI 宿主）接入

### 3.1 接入内容

CI profile 现在挂：

| 插件 | 作用 |
|---|---|
| `a1-recall` | **分层召回 + 主动召回 + 工作集退出**（体系 A 的核心） |
| `cognition-note` | 认知线索（独立挂载） |
| `reflection-opportunity` | 反思机会（独立挂载） |
| `evolve` | **禁用**（与体系 A 互斥：两边都注入 = 双份上下文） |

**evolve 的数据保留**（`D:\dsh\env` 里的 evolve 库不动）⇒ 回滚只需把
`disabled: true` 改回 `false`。

### 3.2 实测：注入真的生效

MINGT headless 探针（真实 Agent 回合）：

```
[a1-recall] plugin loaded
[a1-recall] inject rows=5 chars=980 source=recall
```

**5 条记忆、980 字符**注入进了真实回合。而且模型在推理里**引用了注入的内容**
（它去读 `D:\dsh\dsh-learning\cli\recall.mjs`，正是注入里的一条认知）。

模型**没有**主动调 `memory_search` —— 那是**按需**的（主动召回只在"注入不够用"时发生）。
这次注入已经够用。

### 3.3 ⚠️ 这台机器上 scp 会损坏文件（实测）

把 profile patch 从 MINGT 下载再传回去，中文注释末尾的换行被吃掉：

```
# CI profile 既不�?evolve 也不�?a1-recall...�?- insert:
```

⇒ YAML 报 "bad indentation of a mapping entry"
⇒ **DSH 直接起不来**（`loadProfileDirectory` 对 profile 自己的 patch **不降级**，
只有 bundle 循环降级）。

⇒ 补丁**在 MINGT 上用 Python 直接生成**（`pilot/gen-system-a-patch.py`），零传输。

### 3.4 a1-recall 与独立挂载的冲突

接入后日志出现：

```
[a1-recall] note tools failed: tool "cognition_note" is already registered
```

—— CI profile 里 cognition-note / reflection-opportunity 本来就**独立挂载**，
a1-recall 又注册一遍同名工具。

修：装之前先问"这个名字是否已被注册" ⇒ 日志变成
`[a1-recall] note tools already registered elsewhere — skipped`（不是错误）。

---

## 四、代码位置

| 文件 | 作用 |
|---|---|
| `dsh-learning/learner/materials.mjs` | 反思材料加载（成功优先 + 事件定向 + 别名解析） |
| `dsh-learning/learner/reflect.mjs` | 反思入口（五种结果 + 意图继承 + invalid） |
| `dsh-learning/learner/reconstruct.mjs` | 开放式重构研究（留痕 + 标准落库） |
| `dsh-learning/store/db.mjs` | `project_alias` 表 + `resolveProject` + `decideAccess` |
| `dsh-learning/cli/project.mjs` | 项目别名 CLI |
| `dsh-feishu/plugins/reflection-opportunity.js` | 反思机会工具（可独立挂载） |
| `dsh-feishu/pilot/gen-system-a-patch.py` | MINGT 侧接入 patch 生成（远端生成） |
| `dsh-feishu/pilot/make-system-a-patch.mjs` | 通用接入 patch 生成（处暑/芒果共用逻辑） |

---

## 五、⛔ 芒果机器：缺 SSH 凭据

**可达**：tailscale 名 `desktop-n0hhqn3-2-sys` @ `100.84.28.40:2222`
（`desktop-n0hhqn3-2` @ `100.74.238.39`）—— 端口开着，但**所有密钥都被拒**。

**本地没有它的任何凭据**：`~/.ssh/` 里只有 mingt/laptop/pc/dex_pc 四把，
SSH config 里只有 `mingt` 和 `wy` 两个 Host。

**它的会话日志已从磁盘消失**（978 个 episode 是一次性导入的，源目录 `D:\qjcNetDiskDownload` 不在）。

**它的工作是**：`AI-Teaching-Assistant`（854 回合）+ `g1` 教材项目（124 回合）——
高频、跨会话，正是用户说的"适合作为第一批使用对象"。

⇒ **需要用户提供芒果机器的 SSH 凭据**（或确认另一条访问路径）。

---

## 六、还需要用户做的一步

"在小白马机器上完成几个小问题处理"这一步**需要真人发消息**：
飞书 bot 收不到自己发的消息，而 CI profile 的 `allowedOpenIds` 只放了
`ou_5c4c7da67224805332035e4cce35c3e9`（一个真人）。

⇒ 用户在白马群发一条消息即可触发。环境已就绪：
记忆注入生效、四个工具就位、evolve 已禁用。

建议发：> 查一下 dsh-learning 记忆库现在有多少条认知，然后告诉我你之前对"多层投影"的理解
