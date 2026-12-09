# §5-2 认知线索：落地记录（2026-12-10）

**方案出处**：`20261209103213-DSH-Learning-Cognition-Recall-and-Reflection-Optimization.md` §5
「中速循环：继续正常学习，不强制抽象」第 2 条「认知线索的记录」，
以及 §8 工程实施顺序里的 **P1-1**（"复用项目/阶段状态与 checkpoint，接入完成、瓶颈及认知线索事件"）的前半段。

**这一轮做完的**：认知线索的**记录**机制（写入 → 存储 → 进研究材料 → 状态推进）。
**没做的**：P1-1 的项目事件（完成/瓶颈）、P1-2 的 nightly 低频反思入口。
交接文档第十一节里那三项，这一轮推进了第一项。

---

## 一、一句话结论

**认知线索现在是一条完整的链路，不是一个只写不读的接口。**

```
Agent 在正常任务中形成联想
  → 工具 cognition_note 写入
  → 落进 dsh-learning 的 cognition_note 表（**不进 cognition 表**）
  → 夜间研究循环把它当作**一个**研究种子（预算 1 个/晚）
  → 真实模型查证：出了认知 ⇒ 线索 merged（吸收进那条认知）
                   没出结论 ⇒ 线索 deferred（暂缓，不是丢弃）
```

**端到端已用真实模型跑通**（不是 mock）：见第五节。

---

## 二、方案原文与逐条落地

方案 §5 第 2 条原文：

> **认知线索的记录。** Agent 在正常任务中若形成新联想、观察到重要矛盾或发现现有框架解释不足，
> 可随现有任务记录或一个轻量的 `cognition.note` 接口保存线索。
> **它只是研究材料，不是新的 active 方法论。**
> **不要要求 Agent 每次任务结束填写固定数量的线索。**
>
> 认知线索建议记录：关联项目/任务、原始问题、简述、可能相关的已有认知或经历、提出时间。
> 没有价值的线索可以合并、暂缓，不必全部升级为研究任务。

| 方案要求 | 落地 | 位置 |
|---|---|---|
| 轻量的 `cognition.note` 接口 | 一个工具，两个参数必填 | `dsh-feishu/plugins/cognition-note.js` |
| **只是研究材料，不是新的 active 方法论** | 写进 `cognition_note` 表，**不进 `cognition` 表** ⇒ 永远不会被召回注入、不会被当成已成立的认识 | `store/db.mjs` |
| 不要每次任务都填 | 工具描述里明说"不是每次任务都要记，没有值得记的就不要记" | `NOTE_DESCRIPTION` |
| 关联项目/任务 | `project` / `task_ref` | 存储字段 |
| 原始问题 | `question` | 存储字段 |
| 简述 | `content` | 存储字段 |
| 可能相关的已有认知或经历 | `related_refs` | 存储字段 |
| 提出时间 | `created_at` | 存储字段 |
| **没有价值的线索可以合并、暂缓** | 状态机 `merged` / `deferred` | `updateNoteStatus` |

---

## 三、为什么单独一张表（不塞进 `cognition`）

这是本轮最需要解释的一个设计决定。

`cognition` 表的每一行都受闸门约束：证据引用、近重复去重、容量上限、晋升/退役。
而线索按方案原文是"**没有价值的线索可以合并、暂缓，不必全部升级为研究任务**"——
它天然是一堆**大部分不会被升级**的东西。

如果塞进 `cognition`：

1. **候选池会被噪声淹没**。`reevaluateCandidates` 每晚扫 candidate 集合；
   线索里大部分是"当时的一个念头"，混进去之后，真正有证据的候选被埋掉。
2. **未验证的联想会看起来像待验证的认识**。`cognition.status='candidate'` 的语义是
   "有证据但还没验证过"；一条纯线索的语义是"**连证据都还没有**"。混用会误导读者。
3. **生命周期不同**。线索有 `pending/merged/deferred/promoted`，认知有
   `candidate/active/retired/superseded`。前者是"材料有没有被处理"，后者是"认识成不成立"。
4. **溯源字段语义相反**。认知的 `evidence_refs` 是"**证明它成立**"；
   线索的 `related_refs` 是"**它可能跟什么有关**"。混在一起会污染证据闸门。

---

## 四、状态机

```
                  insertNote
                      │
                      ▼
                  ┌────────┐
                  │pending │  ← 唯一的"材料"状态
                  └───┬────┘
        ┌─────────────┼──────────────┐
        ▼             ▼              ▼
   ┌────────┐  ┌──────────┐   ┌──────────┐
   │ merged │  │ deferred │   │ promoted │
   └────────┘  └────┬─────┘   └──────────┘
        │            │
        │       重新提出（材料又出现了）
        │            │
        │            ▼
        │       ┌────────┐
        └──────▶│pending │
        （拒绝）└────────┘
```

**两条不能违反的规则**（都写了测试）：

- **`merged` 是终态**。已经吸收进一条认知的线索不能复活回 pending ——
  否则它会重新进入研究队列，而研究它产出的又是那条认知，形成循环。
- **`deferred` 可以复活**。暂缓不是丢弃：材料可能以后才到，
  Agent 再次形成同一个联想时（内容哈希相同 ⇒ 同一条线索）它自动回到 pending。

**只有 pending 的线索会被读**（研究种子、重构材料）。已处理的线索不再进材料 ——
否则每晚会把同一批东西再想一遍。

---

## 五、端到端实测（真实模型，不是 mock）

脚本：`dsh-learning/scripts/verify-note-e2e.mjs`（用临时库，不碰生产库）

```
[1] 线索写入：note_5a76a980db8e（inserted）
    内容：怀疑 query 的来源错了：pre-step 触发时用户消息还没落进 session.surface。
[2] 研究种子：3 个，其中线索种子 1 个
    种子正文前 3 行：
      SEED note note_5a76a980db8e
      QUESTION: 为什么第 1 步没有记忆？
      THOUGHT (an unverified lead, NOT evidence): 怀疑 query 的来源错了：…
[3] 调真实模型研究这条线索（可能需要 1–2 分钟）…
    结论类型：NEW_COGMENT
    认知 id：cog_159d26de1bc1
    错误：（无）
[4] 线索状态：merged → cog_159d26de1bc1
    全库线索计数：[{"status":"merged","n":1}]
[5] 产出的认知：
    lesson/active/machine: 在 pre-step 阶段注入记忆时，不能从 session.surface 获取用户消息作为 query 来源，
    因为此时用户消息尚未写入 surface。应改用 claimed messages 作为 query 来源，这样第 1 步就能正确带上记忆。
    证据：["sess-e2e#t1","sess-e2e#t2"]
```

**这是真的模型真的查出来的结论**，而且它抓到了真实的坑（第 1 步没记忆）。
注意种子正文里的 `THOUGHT (an unverified lead, NOT evidence)` ——
那不是装饰，是防止模型拿一条联想当根据。

---

## 六、消费侧：线索怎么变成研究材料

### 6.1 研究种子（`learner/research.mjs`）

- 每晚最多 **1 个**线索种子（`config.researchNoteSeeds`，默认 1）。
  **为什么这么小**：线索是**未经验证**的材料，让它占满研究预算
  就等于让噪声挤掉从真实失败里长出来的种子。
- 跳过最近 14 天研究过的线索（与 `research_trail` 的冷却机制同构）。
- 种子正文里**必须**写明"这是未验证的线索，不是证据"。

### 6.2 重构材料（`learner/reconstruct.mjs`）

`gatherFacts()` 增加了 `leads` 一类材料，`RECONSTRUCTION_PROMPT` 增加了对应段落：

> **认知线索同样只是线索。** 它记录的是"这个 Agent 在正常工作里想到过什么"，
> 可能是真洞察，也可能只是当时的错觉。它值得看，是因为它**指向了某个问题**，
> 不是因为它已经成立。把线索当成结论来重构，是最常见的误用。

**为什么线索是重构最直接的原料**：线索说的正是"现有认知体系解释不了这件事"，
而 `troubles`（失败 episode）只是失败，不一定是**认知**上的瓶颈。

### 6.3 研究器工具面

`makeTools()` 增加了 `note.list` 读工具，研究循环可以在查证过程中
把别的线索一起看进来。

---

## 七、写入侧：Agent 怎么用

### 7.1 工具契约

```
cognition_note(question, content, related?, task_ref?)
cognition_note_list(limit?)
```

**参数里没有 machine/project** —— 作用域只从 Runtime 配置来，
模型不能通过"指定别的项目"把线索写到别处（与 `memory_search` 同一条约束）。

### 7.2 挂载方式（两条）

| 方式 | 场景 |
|---|---|
| 被 `a1-recall` 顺带安装 | 记忆试点臂（a1）、生产桥 |
| **独立挂载**（`plugins/cognition-note.js` 默认导出 `CognitionNote`） | CI profile（`--profile ci`）—— 它既不挂 evolve 也不挂 a1-recall，但线索机制对它同样适用 |

独立挂载时的配置：

```yaml
- insert:
    - id: cognition-note
      name: D:\dsh\dsh-feishu\plugins\cognition-note.js
      config:
        enabled: true
        cliPath: D:\dsh\dsh-learning\cli\note.mjs
        dbPath: D:\dsh\learning\learning.db
```

---

## 八、MINGT（CI 宿主）上的部署与实测

CI profile（`--profile ci`）在 MINGT（小白马）上跑，**既不挂 evolve 也不挂 a1-recall**，
但线索机制对它同样适用（CI 是"专业目标 Agent"，它的洞察最需要变成研究材料）。

### 8.1 挂载

`D:\dsh\home\profiles\ci\cordis.patch.yml` 末尾追加：

```yaml
- insert:
    - id: cognition-note
      name: D:\dsh\dsh-feishu\plugins\cognition-note.js
      config:
        enabled: true
        cliPath: D:\dsh\dsh-learning\cli\note.mjs
        dbPath: D:\dsh\learning\learning.db
```

### 8.2 部署内容

| 文件 | 去向 |
|---|---|
| `store/db.mjs` `learner/research.mjs` `learner/reconstruct.mjs` `learner/prompts.mjs` `cli/nightly.mjs` `cli/report.mjs` `config.mjs` | `D:\dsh\dsh-learning\` |
| `cli/note.mjs` | `D:\dsh\dsh-learning\cli\note.mjs` |
| `plugins/cognition-note.js` `plugins/a1-recall.js` | `D:\dsh\dsh-feishu\plugins\` |

**先备份**：`D:\dsh\backup\dsh-learning-pre-note-<ts>`（整个目录）
与 `D:\dsh\backup\ci-patch-pre-note-<ts>.yml`（profile patch）。

部署后 `dsh --profile ci --dump-config` 确认插件进了合成配置树：

```
> - id: cognition-note
>   name: file:///D:/dsh/dsh-feishu/plugins/cognition-note.js
    config:
      enabled: true
      cliPath: D:\dsh\dsh-learning\cli\note.mjs
      dbPath: D:\dsh\learning\learning.db
```

### 8.3 实测：模型真的调用了工具

用 `headless` profile（临时 `probe-note`）跑一次：

```
[cognition-note] plugin loaded (db=D:\dsh\learning\learning.db)
[cognition-note] registered cognition_note, cognition_note_list
[llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s)
[cognition-note] add "probe: note tool reachable" → inserted note_413ad14dfba2
dsh: reasoning:
Report result. The tool call succeeded. Here's the exact result:
{"ok":true,"action":"inserted","id":"note_413ad14dfba2","count":1,"note":null}
...
So the cognition_note tool is reachable and callable headlessly.
=== rc=0 ===
```

库里的行（`cli/note.mjs list`）：

```json
{
  "total": 1,
  "status": "pending",
  "id": "note_413ad14dfba2",
  "question": "probe: note tool reachable",
  "content": "headless probe verifying the note tool can be called by the model."
}
```

**探针产物已全部清理**（库里的 note 删掉、临时 profile 删掉、临时脚本删掉）。

---

## 九、可观测性

| 位置 | 指标 |
|---|---|
| `cli/report.mjs --json` | `cognitionNotes: {pending: n, merged: n, deferred: n, promoted: n}` |
| `cli/nightly.mjs` 输出 | `notes: {counts: {...}, researched: n}` |
| `research.noteSeeds` | 今晚研究了几条线索 |
| `research_trail` | `seed_kind='note'` 的行 |

**单独列，不混进 `store.cognition`** —— 混进去会让人误以为线索已被验证。

---

## 十、这一轮踩到的坑

### 9.1 SQL 模板字符串里的反引号

`store/db.mjs` 的 `SCHEMA` 是一个**模板字符串**。我在表注释里写了
`线索有 \`status\`（pending / merged…）` —— 反引号把模板字符串提前闭合了，
报错是：

```
SyntaxError: Unexpected identifier 'status'
```

**症状极具误导性**：报错指向注释里的 `status`，看起来像 JS 语法问题，
实际上是 SQL DDL 写在了模板字符串外面。
**教训**：SQL 注释里不要用反引号（中文标点 `「」` 或直接不用引号）。

### 9.2 `CREATE TABLE IF NOT EXISTS` 不补列

第一版 DDL 漏了 `count` 列（重复提出次数），但 `insertNote` 里用了它。
新库正常，**老库会炸**：

```
Error: no such column: count
```

`cognition_note` 是新表，所以现网没影响；但这是 `cognition` 表踩过的同一个坑
（`origin` 列、`shadow_selected_count` 列都补过 `ALTER TABLE`）。
已在 `migrate()` 里补了显式 ALTER，并加了 `noteCols.length` 保护
（表还不存在时 `pragma_table_info` 返回空数组）。

### 9.3 作用域过滤把线索全滤掉了

`listNotes` 最初沿用 cognition 的 `scopeVisible`：按 `machine_id` 过滤。
但夜间研究一次覆盖**多台机器**的 episode，按单机过滤 ⇒
machine 级线索一条都看不见（`machine_id=null` 时所有 machine 级都不可见）。

**修法**：`listNotes` 增加 `machines: [...]` 参数（多机形态），
`selectSeeds` 传"库里已知的机器列表"。单查询路径（`cli/note.mjs list`）
仍然走单机过滤 —— 那里作用域是明确的。

### 9.4 强化时覆盖了 `related_refs`

第一次实现里，"重复提出同一条线索"会把 `related_refs` **覆盖**成新的值。
这会抹掉之前那条关联 —— 而关联恰恰是线索最有价值的部分
（它直接指向相关经历）。

**修法**：取并集。

### 9.5 测试往生产库写数据

第一版 feishu 测试直接打 `/root/.dsh-learning/learning.db`。
写路径在生产库上测会留下一条**永远不消失**的线索，
而生产库的线索是要给研究循环当材料的。

**修法**：写路径改用 `mkdtemp` 临时库。这条是给所有"会写生产库"的测试的通用规矩。

### 9.6 MINGT 上的 headless 探针"卡住"——其实是我的 profile 拷错了

第一次在 MINGT 上验证工具可达性，`headless` 探针**跑了几分钟不出结果**，
而对照组（空 patch）**秒回**。第一反应是"我的插件把 boot 挂死了"。

**真相**：MINGT 上 `profiles/headless/package.json` 的 `dsh.profile.bundles` 实际是
`[@deepseek-ai/dsh-base, dsh-evolve]` —— 那是 **feishu profile 的内容**。
所以我"拷贝 headless profile"拿到的是一个**桥 profile**，
它启动后就在等飞书消息，永远不结束。挂的不是我的插件。

**教训**：
1. **"对照组正常 + 实验组卡住"只能说明差异在实验组，不能直接归因到新代码** ——
   要先确认两组除了变量以外真的只差那一个变量。这里差的是**整个 profile**。
2. 判据是 `--dump-config`：两个 profile 合成出来的东西应该逐行可比。
   当时我只看了行数（389 vs 360），没看内容。

**修法**：用 `--dump-config` 逐行 diff 两边的合成配置树，而不是看行数。

### 9.7 `[]` 空 patch 不能直接追加内容

MINGT 的 headless profile 自带的 patch 文件内容是 `[]`（空列表）。
直接在其后追加 YAML 会得到：

```
Error: dsh: failed to parse overlay .../cordis.patch.yml:
YAMLException: end of the stream or a document separator is expected (6:1)
```

因为 `[]` 已经是一个**完整的流文档**，后面再接内容就成了第二个文档。

**修法**：要么整体替换成真正的列表，要么在列表**内部**追加项。
（生产 CI profile 的 patch 是 `[]` 之后的真实列表，所以追加是安全的 ——
但**必须先看文件长什么样**，不能假设。）

### 9.8 ssh 双引号层会吃掉 PowerShell 的 `$_`

从 Linux 通过 ssh 调 MINGT 的 PowerShell 时：

```bash
ssh mingt "powershell -NoProfile -Command \"... if (\$_ -match ...) { ... } ...\""
```

`$_` 在 ssh 的双引号层被处理掉，结果取回来的是 `"F"`（一个字符），
看起来像"文件格式不对"，其实是**取值的那一步就错了**。

**修法**：用 `Select-String -Path ... -Pattern ...` 取**整行**再在本地解析，
不要在远端用 `$_` 做管道过滤。

**同类问题**：`$s.Line -join "`n"` 里的反引号会被 ssh 层吃掉，
PowerShell 报 "MissingExpressionAfterToken"。改用
`[Console]::Out.Write($s.Line -join [Environment]::NewLine)`。

---

## 十一、这一轮**没有**做的（明确记账）

| 项 | 状态 |
|---|---|
| P1-1 的**项目事件**（完成 / 瓶颈 / milestone） | ❌ 未做 —— 本轮只做了"认知线索"这一半 |
| P1-2 nightly 低频反思入口 | ❌ 未做 —— `cli/reconstruct.mjs` 仍不存在，nightly 里 `reconstruct` 仍是 0 次 |
| 线索的**自动升级**为研究任务 | ❌ 未做 —— 现在线索只能被动等研究循环选中它。方案说"没有价值的线索可以合并、暂缓，不必全部升级为研究任务"，所以不自动升级是符合方案的；但"值得升级的线索"目前也没有主动通道 |
| 线索的**合并**（两条线索指向同一件事） | ❌ 未做 —— `merged` 状态存在，但只能指向一条**认知**，不能指向另一条**线索** |
| CI 侧（`cognitive-investor`）的线索存储 | ❌ 未做 —— 本轮只在 dsh-learning 侧落地 |

---

## 十二、下一步建议

按交接文档第十一节的顺序，**P1-1 的项目事件**是下一项。
但在做之前有一个**前置判断**：

> 线索机制现在能产生材料了。**项目事件的作用是"在什么时候去读这些材料"。**
> 如果 P1-2（反思入口）还没做，P1-1 产出的事件也只会积压 ——
> 没有消费者的事件通道就是第二个"只写不读"。

⇒ **建议先做 P1-2（nightly 低频反思入口），再做 P1-1（项目事件）。**
理由：P1-2 是**消费侧**，P1-1 是**产生侧**；先有消费者，产生侧才有意义。

但 P1-2 有个**判断层风险**（交接文档第十一节已经写明，这里再强调一次）：
若做成"每周必跑一次重构"，就退回"为产出而产出"。
指标应是**"不需要"的占比** —— 十周里九周说"不需要"是健康的。

---

## 十三、给下一个接手的人

1. **线索不是认知。** 它进 `cognition_note` 表，不进 `cognition` 表。
   如果你看到有人想把它合并进 `cognition`，先问一句"它的证据闸门谁来判"。
2. **`merged` 是终态。** 别写代码让它复活回 pending（会循环）。
3. **预算很小是故意的**（1 个/晚）。线索是未验证材料，放开会让噪声挤掉真实失败。
4. **别把线索当证据。** 种子正文里那句 `NOT evidence` 不是装饰。
5. **测试不要打生产库。** 写路径用临时库。
