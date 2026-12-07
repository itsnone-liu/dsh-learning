# DX-2026-12-07 — dsh-learning 夜间学习任务 cron 报错诊断（只读诊断）

- 诊断日期：2026-12-07
- 代码基线：`/root/dsh-ws/dsh-learning` @ `2e0f2f2d6acc7b5e00d9115ffa52eeac9a098075`
- 数据库：`/root/.dsh-learning/learning.db`（17.8 MB）
- 方法：**只读**。未修改任何源文件、未运行 nightly、未写库。所有复现脚本写在 `/tmp/dshdiag/`。
- 时间基准：本报告除特别注明外，**一律用本地时间 UTC+8**。

---

## 0. 结论摘要（TL;DR）

**不能**作为生产学习器依赖。共发现 **3 个独立的致命缺陷** + 2 个次要缺陷：

| # | 缺陷 | 位置 | 后果 |
|---|---|---|---|
| **A** | `redact()` 的正则吞掉 JSON 转义反斜杠，破坏 JSON 结构 → `JSON.parse` 抛错 → 整个 nightly 进程崩溃 | `lib/redact.mjs:24` + `collector/normalize.mjs:216` | **每次 nightly 都崩**；`collect` 之后的 observe/research/topics/promotion 全部不执行 |
| **B** | `reevaluateCandidates` 找不到源 episode → `after=0` → env_fact **自验证** | `learner/curate.mjs:230-232` | 46/49 条 candidate 的晋升判定失真；"先验证后激活"的闸门形同虚设 |
| **C** | `distinctSessions` 用 `split(':')[0]` 统计 → `#t` 形式的 ref 被算成多个 session | `learner/curate.mjs:157` + `:239` | 1 条 insight **仅凭计数膨胀**被激活 |
| D | `listSessionLogs` 只扫 2 层目录，archive 实际有 3–4 层 | `collector/collect.mjs:40-53` | **963 个归档会话从未被采集**（980 个里只有 17 个进了库） |
| E | 崩溃无 try/catch，且收集按 mtime 倒序，坏文件挡在前面 | `collector/collect.mjs:107` + `:144` | 单个坏文件阻断整夜，后续文件永远排在它后面 |

---

## 1. 错误本体：原文与发生频率

### 1.1 错误原文

`/root/.dsh-learning/cron.log` 第 184–221 行（**两段完全相同的堆栈**：184–200 是第一段，205–221 是第二段）：

```
<anonymous_script>:1
{"objective":"云百炼订阅有minimax模型吗","attemptBlob":[{"seq":346,"name":"bash","digest":"bash:901600f6c893", ...
                                                                                (1020 个空格)
SyntaxError: Expected ',' or '}' after property value in JSON at position 5935 (line 1 column 5936)
    at JSON.parse (<anonymous>)
    at buildEpisode (file:///root/dsh-ws/dsh-learning/collector/normalize.mjs:216:23)
    at normalizeSession (file:///root/dsh-ws/dsh-learning/collector/normalize.mjs:184:19)
    at collectFile (file:///root/dsh-ws/dsh-learning/collector/collect.mjs:107:20)
    at runCollect (file:///root/dsh-ws/dsh-learning/collector/collect.mjs:150:17)
    at file:///root/dsh-ws/dsh-learning/cli/nightly.mjs:55:38
    at Array.map (<anonymous>)
    at file:///root/dsh-ws/dsh-learning/cli/nightly.mjs:55:24
    at ModuleJob.run (node:internal/modules/esm/module_job:343:25)
    at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:665:26)

Node.js v22.22.1
```

- 抛错点：`normalize.mjs:216` 的 `JSON.parse(safe.text)`，由 `normalize.mjs:184` 的 `buildEpisode(...)` 调用触发。
- `Node.js v22.22.1` = **未捕获异常终止**，退出码非 0。
- 该堆栈**没有对应的 `learning.log` summary 行**，因为崩溃发生在 `nightly.mjs:55`（collect 阶段），第 154 行的 `log(summary)` 根本没机会执行。

### 1.2 发生频率 —— 精确时间线

`learning.log` 的 nightly 记录是 **UTC**，换算成本地时间（+8）后与 `cron.log` 严格对齐：

| 本地时间 | 事件 | 结果 |
|---|---|---|
| 12-03 19:43 / 19:46 / 19:47 | nightly（手动调试） | ✅ 成功（`inserted=622 / 0 / 0`） |
| 12-03 20:59 / 21:37 / 21:38 | nightly（手动调试） | ✅ 成功（`inserted=11 / 5 / 0`） |
| **12-04 04:41** | nightly（cron） | ✅ 成功（`files=40 eps=644 ins=6`） |
| **12-05 04:41** | nightly（cron） | ✅ 成功（`files=31 eps=590 ins=1`）— **最后一次成功** |
| **12-06 04:40** | nightly（cron） | ❌ **崩溃**（cron.log 第 184–200 行） |
| 12-06 09:00 | digest（cron，周日） | ✅ **成功**（`weekly-digest.md` mtime = 12-06 09:00:03；digest **不走 collect**，见 §5.5） |
| **12-07 04:40** | nightly（cron） | ❌ **崩溃**（cron.log 第 205–221 行） |
| 12-07 09:00 | digest | 不触发（只排周日） |

**频率 = 自毒事件出现后 100% 崩溃（2/2 次 nightly）。**

**触发时点可精确定位**：毒工具调用事件写入于 **12-05 16:04:12**（会话文件内 turn 4 的 seq=425）。
- 12-05 04:40 那次：毒文件里只有 turn 1–3（turn 4 从 12-05 16:02 才开始）→ **不崩**。
- 12-06 04:40 那次：毒文件已含 turn 1–7 → **崩在第 1 个文件**（`stage_event` 里 12-06 无任何 `collected` 记录，佐证：一个 episode 都没插进去）。
- 12-07 04:40 那次：**崩在第 2 个文件**（`stage_event` 显示 12-07 04:40:01 有 `collected value=22`，即第 1 个文件成功插了 22 个 episode，然后崩在第 2 个）。

> **不是偶发，是"毒文件一旦被扫到就必崩"。**

---

## 2. 根因定位

### 2.1 链条

`collector/normalize.mjs:215-216`：

```js
const safe = redact(JSON.stringify({ objective, attemptBlob, result, signal }));
const parsed = JSON.parse(safe.text);     // ← 抛错点（normalize.mjs:216）
```

`redact()` 在**已经 JSON 序列化之后**对整串文本做正则替换。当被替换的文本里含有 JSON 转义反斜杠时，替换会**吃掉那个反斜杠**，从而破坏 JSON 结构。

### 2.2 精确机制（已用真实数据复现）

罪魁是 `lib/redact.mjs:24` 的赋值类规则：

```js
[
  /\b([A-Za-z0-9_]*?(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY))\b\s*[:=]\s*("[^"\n]{8,}"|'[^'\n]{8,}'|[^\s"',;]{8,})/g,
  '$1=',
],
```

第三个分支 `[^\s"',;]{8,}` 会把**结尾的反斜杠**一起吞掉（反斜杠不在排除集里）。

最小复现（`/tmp/dshdiag/minimal.mjs`）：

```
PRE : {"args":"grep -rhoE \\\"DASHSCOPE_API_KEY=sk-[A-Za-z0-9]{4}\\\" --include=\\\".env\\\""}
POST: {"args":"grep -rhoE \\\"DASHSCOPE_API_KEY=[REDACTED]" --include=\\\".env\\\""}
=> INVALID: Expected ',' or '}' after property value in JSON at position 54 (line 1 column 55)
```

原始 shell 命令里有 `grep -rhoE \"DASHSCOPE_API_KEY=...\"`（带转义引号的 grep pattern）。JSON 序列化后变成 `\\\"DASHSCOPE_API_KEY=sk-[A-Za-z0-9]{4}\\\"`；正则把值匹配成 `sk-[A-Za-z0-9]{4}\`（**含尾随反斜杠**），替换成 `[REDACTED]` 后 `\\\"` 变成 `\"` —— **JSON 的字符串终止引号被吃掉了**，字符串一路吞到下一个 `"`，结构崩掉。

### 2.3 真实数据验证

用真实毒会话重放（`/tmp/dshdiag/pinpoint2.mjs`、`exact.mjs`）：

```
turn=4 attempts=17 hits=4 preOK=true postOK=false
   Expected ',' or '}' after property value in JSON at position 4379
culprit attempt seq= 425  hits=1
   BROKEN REGION: ...\"DASHSCOPE_API_KEY=[REDACTED]\" --include=...
```

毒文件定位（`/tmp/dshdiag/replay.mjs` 重放全部 33 个 live 会话文件，**复现出完全相同的错误与相同的 position 5935**）：

```
CRASH file= /root/.dsh/sessions/--root-project-workspace-stock-selector-v2--/session-bd8a9216-3512-47f7-81f9-0198ca39cc72/session.v4.jsonl.zstd
   error: Expected ',' or '}' after property value in JSON at position 5935 (line 1 column 5936)
   mtime= 2026-12-06T11:50:07.749Z  size= 1155322
ok=32 crashing=1
```

字节级 diff（`exact.mjs`）显示首个分歧点正好在密钥值处：

```
PRE : ...\\\"; grep -rhoE \\\"DASHSCOPE_API_KEY=sk-[A-Za-z0-9]{4}\\\" --include=...
POST: ...\\\"; grep -rhoE \\\"DASHSCOPE_API_KEY=[REDACTED]\" --include=...
```

### 2.4 崩溃为何没有被兜住

`collect.mjs:90-92` 对 `decodeSessionLog` 做了 try/catch，**但 `normalizeSession`（第 107 行）漏了**。异常直接冒泡：

`normalizeSession` → `collectFile` → `runCollect`（`collect.mjs:150`）→ `nightly.mjs:55` 的 `roots.map(...)` → 进程终止。

因此 `nightly.mjs:97` 之后的 `agentMemory` / `observe` / `research` / `topics` / `promotion` / `capacity` **全部不执行**。

---

## 3. 影响范围

### 3.1 直接损失：一个会话文件从未被采集

| 项 | 值 |
|---|---|
| 毒文件 | `/root/.dsh/sessions/--root-project-workspace-stock-selector-v2--/session-bd8a9216-3512-47f7-81f9-0198ca39cc72/session.v4.jsonl.zstd` |
| 大小 / 最后 mtime | 1,155,322 B / 2026-12-06 19:50:07 |
| 回合数 | **13 个 turn**（turn 1–13，seq 7–2003） |
| 时间跨度 | 12-05 10:49 → 12-06 19:49 |
| 丢失 episode | **约 13 个** |
| 丢失时段 | **12-05 10:49 ~ 12-06 19:49（约 33 小时）** |
| DB 状态 | **0 个 episode**（完全没被采集） |

### 3.2 间接损失：崩溃阻断后续文件（这才是大头）

`collect.mjs:144` 按 mtime **倒序**取文件。12-07 04:40 那次的实际顺序是：

```
file#1  session-a110e199-...  (mtime ≥12-07 00:26)  → 成功，插入 22 个 episode（rowid 1629–1650）
file#2  session-bd8a9216-...  (mtime 12-06 19:50)   → ★毒文件★ CRASH
file#3..27  (mtime 更旧，含 12-03/12-04 的会话)      → 永远不会被处理
```

**关键：这不是"部分会话失败"，而是"整夜零产出"。** 12-07 04:40 那次只有第 1 个文件进了库；12-06 04:40 那次**一个文件都没进去**。

用当前磁盘状态模拟（`/tmp/dshdiag/sim.mjs`）：

```
sessions: 33 files discovered by listSessionLogs
sessions-archive: 0 files discovered by listSessionLogs
file#6 12-06T11:50Z session-bd8a9216-...   <<< POISON: CRASH HERE
  => CRASH. files processed before crash: 5
  => files in candidate slice NOT reached: 27
```

> 换句话说：**每晚有新文件追加到最前面都不会被采集**，因为毒文件按 mtime 仍排在很前面。只有当它被修复或归档后，被阻断的 27 个文件才会回来。

### 3.3 收集器"永不前进"与 checkpoint 失效

`collect.mjs:159` 的 `setCheckpoint` 在每个成功文件后写入。但 **`cli/nightly.mjs:55-61` 根本没有传 `sinceTime`，也从未调用 `getCheckpoint`**（`collect.mjs:22` import 了却没用）。`runCollect` 的默认 `sinceTime = 0` → **每晚都从 0 全量重扫**。

这意味着：
- 幂等性 100% 依赖 `upsertEpisode` 的 `episode_id` 去重，而不是 checkpoint；
- checkpoint 表当前状态（`last_time` 都很旧）只是"最后一次处理的文件 mtime"，不是有效的续扫水位。

### 3.4 episode 数量的断层

`episode` 表按天分布（本地时间）：

```
11-02: 28    11-09: 10    11-16: 34    11-23: 58    11-30: 60
11-03:  1    11-10:  8    11-17: 34    11-24:139    12-01: 29
11-04: 32    11-11: 25    11-18: 21    11-25: 83    12-02:247
11-05: 19    11-12: 19    11-19: 44    11-26:153    12-03: 71
11-06: 12    11-13: 15    11-20: 29    11-27: 33    12-04:  1   ← 断层
11-07:  6    11-14: 73    11-21: 46    11-28: 36    12-05:  0   ← 无
11-08: 13    11-15:107    11-22: 70    11-29: 72    12-06: 18
                                       12-07:  4   ← 崩溃那夜只进了 4 个
```

11 月每天 10–150，12-04 之后掉到 0–4/天。**这个断层不是"筛选严"，是采集器根本没跑到。**

### 3.5 更大的黑洞：963 个归档会话从未被采集

`collector/collect.mjs:40-53` 的 `listSessionLogs` 只扫 **2 层**（`root/projectDir/sessionDir/*.jsonl.zstd`）：

```js
for (const projectDir of readdirSync(root)) {        // 第 1 层
  for (const sessionDir of entries) {                 // 第 2 层
    files = readdirSync(dir).filter(f => f.endsWith('.jsonl.zstd'))
```

但 `config.mjs:33` 把 `archiveRoot` 设为 `~/.dsh/sessions-archive`，实际结构是 **3–4 层**：

```
sessions-archive/auto-20261206_041701/--root-project-workspace-stock-selector-v2--/<sessionId>/session.v4.jsonl.zstd
                                                     ↑第1层            ↑第2层                    ↑第3层  ↑第4层
```

实测：

```
sessions: 33 files discovered by listSessionLogs
sessions-archive: 0 files discovered by listSessionLogs
```

| 集合 | 磁盘上的会话数 | 已进 DB | **从未采集** |
|---|---|---|---|
| `sessions/`（live） | 33 | 27 | **6** |
| `sessions-archive/` | 980 | 17 | **963** |
| 合计 | 1,013 | 44 | **969** |

**收集器只能看到 33/1013 = 3.3% 的会话文件。**

DB 侧印证：978 / 1650 = **59% 的 episode 来自 mangzhong@desktop-n0hhqn3**，且那些会话的原始日志**已从磁盘完全消失**（`sessions/` 和 `sessions-archive/` 都找不到）。它们是**一次性导入**进来的，不在 nightly 路径上。所以 `sessions_learned` 里那 393 条 mangzhong 记录跟 nightly 的 `inserted` 数字毫无关系。

---

## 4. cognition 表的证据引用健康度

`cognition` 表 91 行（33 active / 49 candidate / 9 retired），共 **183 条 evidence_refs**。

### 4.1 引用格式有两套，且互不兼容

| 格式 | 条数 | 产生者 | 能否解析回 episode |
|---|---|---|---|
| `sessionId:seq`（如 `session-47d1…:1895`） | 154 | 观察器/反思器（`parse.mjs:25` 的 `EVIDENCE_RE`） | 需二次解析；**当前代码解析不出来**（见 §4.4） |
| `sessionId#tNN`（如 `session-6768…#t67`） | 25 | 研究者循环（直接用 `episode_id`） | **能**（就是 episode_id） |
| `sessionId:tNN`（无 `#`） | 4 | 混合/畸形 | **不能** |

### 4.2 悬空引用统计

以**磁盘上的原始会话日志**为基准（遍历 `sessions/` + `sessions-archive/` 全部 1,013 个文件，提取真实 seq 集合）：

| 判定 | 条数 |
|---|---|
| ✅ seq 在原始日志中存在 | 55 |
| ❌ **session 在磁盘上完全找不到** | **99** |
| ❌ seq 非数字（`session-…:t74`） | 4 |
| ➖ `#tNN` 形式（无法按 seq 判定） | 25 |

**悬空率：103 / 183 = 56%**（按可判定项计 103/158 = 65%）。

**受影响的 cognition 行：48 / 91（53%）**。按状态：candidate 68 / active 20 / retired 15。

### 4.3 悬空的真实成因：源会话已被归档删除，不是"引用了不存在的 episode"

那 46 个"session 不在磁盘上"的 session **全部在 `episode` 表里有数据**（46/46）。也就是说：

> 这些 cognition 指向的 episode **是真实存在、已经落库的**，只是**原始 `.jsonl.zstd` 日志已被归档清理**（`sessions-archive/` 里也找不到，可能被 `cleanup-20261001_211931` / `poisoned-202610252311` 之类目录删掉）。

所以证据链的**第一段**（cognition → episode）是通的，**第二段**（episode → 原始日志）断了。`ep.get` 取证、证据跨度复核都无法回到原始日志。

### 4.4 但更严重：有些引用连 episode 都定位不到

`curate.mjs:230` 的源 episode 查找：

```js
const sourceEpisode = evidence.length
  ? db.prepare('SELECT * FROM episode WHERE episode_id = ?').get(String(evidence[0]).replace(/:\d+$/, ''))
  : null;
```

它把 `sessionId:seq` 的 `:seq` 去掉后去 `episode.episode_id` 里找 —— 但 **`episode_id` 的真实格式是 `sessionId#tN`**（`normalize.mjs:219`）。所以 `sessionId:seq` 形式的 ref **永远查不到 episode**。

实测 49 条 candidate：

```
source episode FOUND=3   NOT FOUND=46
```

**46/49 的 candidate 查不到源 episode** → `after = 0` → 直接后果见 §6 缺陷 B。

---

## 5. nightly 各计数字段的含义解读

`cli/nightly.mjs:142-153` 组装 summary，`nightly.mjs:27` 写入 `learning.log`（JSONL），`console.log` 打印到 `cron.log`。

### 5.1 `collect.files` / `episodes` / `bytes` / `inserted`

来源：`cli/nightly.mjs:62-67`（对每个 root 的 `runCollect` 求和），底层 `collect.mjs:146-160`。

| 字段 | 含义 | 陷阱 |
|---|---|---|
| `files` | 本次**尝试处理**的会话文件数（不是成功的） | `collect.mjs:151` 在 `collectFile` **之前**就 `stats.files += 1`；返回 `skipped` 也计数。**崩溃时这个数字根本不会输出。** |
| `episodes` | 解析出的 episode 总数 | 包含已存在的（不是新增） |
| `inserted` | **真正新插入 DB 的行数** | `collect.mjs:117` 只在 `verdict === 'inserted'` 时 +1。`upsertEpisode`（`db.mjs:197-221`）按 `episode_id` 判重：内容完全相同 → `'unchanged'`；有差异 → `'updated'`（**不计入 inserted**）。 |
| `bytes` | 读过的原始日志字节 | 受 `maxRawBytesPerRun`（40 MB）限制 |

### 5.2 `inserted=1` 到底是什么意思？—— **不是"筛选严"，是"几乎没采到东西"**

`learning.log` 的完整 nightly 历史（本地时间）：

| 本地时间 | files | episodes | **inserted** | bytes | promotion | shadowRecall |
|---|---|---|---|---|---|---|
| 12-03 19:43 | 40 | 622 | **622** | 32.7 MB | — | — |
| 12-03 19:46 | 40 | 622 | **0** | 32.8 MB | 1/5 | 15/2 |
| 12-03 19:47 | 40 | 622 | **0** | 32.8 MB | 0/6 | 14/2 |
| 12-03 20:59 | 40 | 629 | **11** | 33.7 MB | 2/14 | 20/9 |
| 12-03 21:37 | 40 | 634 | **5** | 34.1 MB | 2/20 | 20/11 |
| 12-03 21:38 | 40 | 634 | **0** | 34.1 MB | 0/18 | 20/12 |
| **12-04 04:41** | 40 | 644 | **6** | 34.8 MB | 4/53 | 20/8 |
| **12-05 04:41** | 31 | 590 | **1** | 31.4 MB | 0/49 | **1/0** |
| 12-06 04:40 | — | — | **崩溃** | — | — | — |
| 12-07 04:40 | — | — | **崩溃**（崩前插了 22） | — | — | — |

**解读：**

1. **`inserted` 的语义是"新出现的 turn"，不是"本夜处理的文件数"。** 首跑 622 是冷启动全量灌入；之后 `inserted=0` 是因为 `episode_id = sessionId#tN` 已存在、内容没变 → `'unchanged'`。

2. **`inserted=1` 的真实含义：那一夜只有 1 个 turn 是"全新的"。** 根因不是筛选器严：
   - 同一夜的 `files=31, episodes=590, bytes=31.4 MB` —— 一次读进 590 个 episode，**筛选器根本没在筛**；
   - 源头少了 980 个文件（§3.5）；
   - 已有的 1650 个 episode 覆盖了绝大部分可见内容。

3. **最硬的信号是 `shadowRecall: {candidates: 1, withHits: 0}`**（12-05 那夜）。`cli/nightly.mjs:76-78` 是这样取的：

   ```js
   const recent = db.prepare('SELECT ... FROM episode WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?')
     .all(Date.now() - 86_400_000, shadowBudget);   // shadowBudget = 20
   ```
   即"过去 24 小时内、最多 20 条 episode"。12-05 那夜过去 24 小时只有 **1 个** episode 落库 → `candidates: 1`。
   **这直接证明 collector 基本没采到东西：不是采到了被筛掉，是根本没有新数据进库。**
   对比 12-03：`candidates: 20`（= LIMIT 上限，说明 24h 内 episode 远超 20 条）、`withHits` 8–12。

4. `promotion.checked` 5 → 6 → 14 → 20 → 53 → 49 单调增长 = candidate 池在涨。
   `promotion.promoted=4`（12-04 那夜）全部理由是 `env_fact_verified_later`，`verified` = 15 / 20 / 15 / 21 —— **这些数字太大了**，见 §6 缺陷 B。

### 5.3 `observe` 字段

`cli/nightly.mjs:105` → `learner/observe-session.mjs`。单位是 **session**（不是 episode）：
- `sessions` = 本夜处理的会话数
- `calls` = LLM 调用数
- `candidates` / `inserted` = 产出的候选认知数 / 实际入库数
- `chunkedSessions` = 因过长被切块的会话数
- `notesUsed` = 复用了多少已有笔记
- `parseRejected` = 模型输出格式不对被丢弃的行数
- `blockedChunks` / `blockedSessions` = 被 provider 拒绝的块/会话

### 5.4 `research` / `topics` / `capacity` / `agentMemory`

- **`research`**：研究者循环。`seeds` = 本夜种子数，`openSamples` = 其中开放抽样数，`calls`/`toolCalls` = 模型/工具调用数，`conclusions` = 结论分布。
  **注意：`conclusions: {NOTHING: 6}` —— 12-04 和 12-05 连续两夜全部 6 个种子都以 "NOTHING" 收场，`cognition: null`。研究循环目前 0 产出。**
- **`topics`**：跨项目主题研究。`groups=1`，`cognition: null` —— 同样 0 产出。
- **`capacity`**：active 集的数量/字符上限与退休情况。当前 `{retired: 0, overBy: 0}`。
- **`agentMemory`**：**宿主 agent 自己的记忆库**（`/root/.dsh/storages/evolve_memory.json`），与 dsh-learning 的库无关，但它是"学到的东西能不能被 agent 看到"的瓶颈：
  ```
  pending=43/50        ← 快满，满则 memory_remember 静默返回 {saved:false}
  confirmedChars=185989/80000   ← 超预算 105,989
  ```
  日志里的 WARNING 原文：*"pending 满会让 memory_remember 静默返回 {saved:false}；需要人工 confirm/reject 腾位"*。

### 5.5 `digest`（周报）为什么没崩

`cli/digest.mjs` 里 **0 处** 引用 `runCollect`/`normalize` —— 它只读 DB（`openStore(config.dbPath, { readonly: true })`）并渲染 Markdown/推飞书。所以 12-06 09:00 的周报正常产出（`weekly-digest.md` mtime = 12-06 09:00:03，rows=81，experience=47），**而它渲染的正是那批被污染的 active cognition**。

---

## 6. 结论

### 6.1 现在能不能作为生产学习器依赖？

**不能。** 四个独立的硬阻断：

1. **夜间任务整体不可用**：自 12-05 16:04 毒事件写入起，**nightly 100% 崩溃**（12-06、12-07 连续两次）。崩溃在 collect 阶段，observe / research / topics / promotion / capacity 全部不执行。连续两次崩溃 = **连续两夜零学习**。

2. **即使不崩，采到的数据也只占 3.3%**：`listSessionLogs` 目录层级假设错误，980 个归档会话里 **963 个从未采集**；1650 个 episode 里 978 个来自一次性导入，不在 nightly 路径上。

3. **认知闸门失真，active 集合不可信**：
   - **缺陷 B（自验证）**：`curate.mjs:230` 的源 episode 查找对 `sessionId:seq` 形式永远失败（`episode_id` 实际是 `sessionId#tN`）→ `after=0` → `verifiedByLaterEpisode` 把候选**自己的源 episode** 当成"后续独立验证"。实测 12-04 晋升的 4 条 `env_fact`：

     | cognition | probe | verified（现状 after=0） | verified（正确的 after） |
     |---|---|---|---|
     | `cog_19c2142c8397` | `/root/.ssh/pc_ed25519` | **15** | **1** |
     | `cog_9af21a1e04ce` | `/root/dsh-ws/dsh-learning` | 22 | 19 |
     | `cog_3ab553aa64e7` | `/root/.ssh/pc_ed25519` | **15** | **1** |
     | `cog_5ba9ca675c07` | `/dsh-learning` | 23 | 20 |

     4 条里**有 2 条从 15 掉到 1** —— 它们**本不该被激活**。这与 `curate.mjs:84-88` 注释里写的"没有 `after` 约束，每个 env_fact 都会自我验证"完全吻合，注释说对了问题，但**修复没生效**。

   - **缺陷 C（证据跨度虚高）**：`cog_e52a9be523a4`（insight，active）声称"跨 session 洞察"，但 5 条 ref **全部来自同一个 session 的 5 个不同 turn**。`curate.mjs:157` 的 `split(':')[0]` 对 `session-6768…#t67`（无 `:`）返回**整个字符串**（含 `#t67`）→ 每个 turn 算一个独立 session → `distinctSessions=5 ≥ 2` → 满足 `insight_two_sessions` 闸门。**真实跨 session 数 = 1。**

4. **证据引用大面积悬空**：183 条 ref 里 103 条（56%）无法回到原始日志；48/91（53%）条 cognition 受影响。

**一句话给决策者：影子模式（只记录不注入）的设计是对的，现在这个状态绝不能打开注入开关。** 即使打开，注入的也会是 1 条自验证通过的 env_fact + 1 条虚假的 insight。

### 6.2 最小修复

#### P0-1 — 修 `lib/redact.mjs`（真正的病根）

**文件**：`/root/dsh-ws/dsh-learning/lib/redact.mjs`
**位置**：**第 24 行**的赋值类规则，`redact()` 内
**改法（最小）**：把三种匹配形式的字符集都排除反斜杠：

```js
// lib/redact.mjs:24
// 原：("[^"\n]{8,}"|'[^'\n]{8,}'|[^\s"',;]{8,})
// 改：("[^"\\\n]{8,}"|'[^'\\\n]{8,}'|[^\s"',;\\]{8,})
/\b([A-Za-z0-9_]*?(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY))\b\s*[:=]\s*("[^"\\\n]{8,}"|'[^'\\\n]{8,}'|[^\s"',;\\]{8,})/g,
```

**更稳妥的治本方案（推荐）**：不要在 JSON 序列化**之后**做文本级正则替换。改为**对结构化字段分别 redact**，再 `JSON.stringify` —— 这样无论原文含什么转义，输出必然是合法 JSON。

**文件**：`/root/dsh-ws/dsh-learning/collector/normalize.mjs`
**函数**：`buildEpisode()`，**第 215-216 行**
```js
const safe = redact(JSON.stringify({ objective, attemptBlob, result, signal }));
const parsed = JSON.parse(safe.text);
```
改为：
```js
const safeObjective = redact(objective);
const safeResult = redact(result);
const safeSignal = redact(signal);
const safeArgs = attemptBlob.map((a) => ({ ...a, args: redact(a.args).text }));
const parsed = {
  objective: safeObjective.text,
  attemptBlob: safeArgs,
  result: safeResult.text,
  signal: safeSignal.text,
};
const redactionHits = safeObjective.hits + safeResult.hits + safeSignal.hits
                    + safeArgs.reduce((n, a) => n + 0, 0);
```
并把 `redaction_hits: safe.hits`（第 232 行）改成各字段 hits 之和；第 216 行的 `JSON.parse` 可以直接删掉。

#### P0-2 — 给 `collectFile` 加 try/catch（防止单个坏文件阻断整夜）

**文件**：`/root/dsh-ws/dsh-learning/collector/collect.mjs`
**函数**：`collectFile()`，**第 86–124 行**，具体是 **第 107 行**的 `normalizeSession(...)`
**改法**：包 try/catch，catch 时
```js
return { episodes: 0, inserted: 0, updated: 0, skipped: 'normalize:' + error.message.slice(0, 120) };
```
并 `recordStage(db, { stage: 'collected', signal: 'normalize_failed', value: 1 })`。
> `collect.mjs:90-92` 已经对 `decodeSessionLog` 做了完全相同的防御，`normalizeSession` 漏了 —— 这是同一个防御模式的遗漏。

同时在 `runCollect`（`collect.mjs:147-160`）里，`res.skipped` 应该**记录并继续**，而不是中断整个循环。

#### P0-3 — 修 `listSessionLogs` 的目录层级假设

**文件**：`/root/dsh-ws/dsh-learning/collector/collect.mjs`
**函数**：`listSessionLogs()`，**第 37–76 行**（具体是第 40-53 行的两层循环）
**改法**：改成**递归**遍历（至少 4 层），而不是假设固定 2 层。
**这一条是数据量的最大杠杆**：直接让 963 个从未采集的归档会话进入采集范围。

### 6.3 P1 —— 影响"学到的知识是否可信"（不影响崩不崩）

#### P1-1 — 修 `reevaluateCandidates` 的源 episode 查找（缺陷 B）

**文件**：`/root/dsh-ws/dsh-learning/learner/curate.mjs`
**函数**：`reevaluateCandidates()`，**第 229–232 行**
```js
const sourceEpisode = evidence.length
  ? db.prepare('SELECT * FROM episode WHERE episode_id = ?').get(String(evidence[0]).replace(/:\d+$/, ''))
  : null;
```
**问题**：`sessionId:seq` 去掉 `:seq` 后是 `sessionId`，而 `episode_id` 是 `sessionId#tN` → 永远查不到 → `after = 0` → 自验证。

**改法**：把 `sessionId:seq` 解析成 `(session_id, seq)`，用
```sql
SELECT * FROM episode WHERE session_id = ? AND evidence_refs LIKE ?
```
定位含该 seq 的 episode；**关键是 `after` 必须是晚于源 episode 的非零时间戳**，否则 `verifiedByLaterEpisode` 的 `started_at > ?` 约束形同虚设。
（`#tN` 形式的 ref 则可直接 `episode_id = ref` 命中。）

#### P1-2 — 修 `distinctSessions` 的统计口径（缺陷 C）

**文件**：`/root/dsh-ws/dsh-learning/learner/curate.mjs`
**位置**：`applyCandidate()` **第 157 行** 与 `reevaluateCandidates()` **第 239 行**
```js
const evidenceSessions = [...new Set((candidate.evidence ?? []).map((r) => String(r).split(':')[0]))];
```
**问题**：`session-6768…#t67` 没有 `:`，`split(':')[0]` 返回整个字符串（含 `#t67`）→ 每个 turn 算一个独立 session。

**改法**：加一个统一的归一函数，两处都改用它：
```js
function refSessionId(ref) {
  const s = String(ref);
  const hash = s.indexOf('#');
  if (hash !== -1) return s.slice(0, hash);              // sessionId#tNN
  const colon = s.lastIndexOf(':');
  return colon === -1 ? s : s.slice(0, colon);              // sessionId:seq
}
```
改完后 `cog_e52a9be523a4` 的 `distinctSessions` 从 5 掉到 1 → **不再是 active**。

#### P1-3 — 统一 evidence_ref 格式

现在 `sessionId:seq`（154 条）和 `sessionId#tN`（25 条）并存。建议**统一成 `sessionId:seq`**（与 `parse.mjs:25` 的 `EVIDENCE_RE` 一致），或在 `cognition` 表加一列存真正的 `episode_id`，避免每次都靠字符串猜。

### 6.4 修复后需要做的补救

1. **重跑历史采集**：P0-3 修好后跑一次 `bin/dsh-learning backfill`（或让 nightly 连跑几夜），把 963 个归档会话补进来。
2. **重算 cognition 的证据状态**：修完 P1-1/P1-2 后，把 46 条"查不到源 episode"的 candidate 重新过闸门 —— 预计相当一部分（尤其 `cog_19c2142c8397`、`cog_3ab553aa64e7`，verified 从 15 掉到 1）应当**降级回 candidate**。
3. **`cog_e52a9be523a4`（insight）应立即降级**为 candidate。
4. **修 `agentMemory` 拥堵**：`pending=43/50`、`confirmedChars` 超预算 105,989 —— 宿主记忆库已经写不进去了，"学到的东西"根本到不了 agent 看的地方。
5. **周报需要重发**：12-06 09:00 的 `weekly-digest.md`（81 行）渲染的是被污染的 active 集合。

### 6.5 给决策者的一句话

> **现在不能依赖。** 最小可用路径是 **P0-1（`lib/redact.mjs:24` 或 `collector/normalize.mjs:215`）+ P0-2（`collector/collect.mjs:107` 加 try/catch）+ P0-3（`collector/collect.mjs:37` 递归遍历）** —— 三处改动，nightly 就能从"100% 崩溃 + 只看到 33/1013 个文件"恢复到"不崩 + 全量采集"。
> 但要让 active 集合**可信**，还必须补 **P1-1（`learner/curate.mjs:230`）** 和 **P1-2（`learner/curate.mjs:157` 与 `:239`）**，否则"激活的门是自证的、证据跨度是虚的"。
> **在这两组都修完并重跑校验之前，保持影子模式，不要开注入。**

---

## 附：复现脚本位置（只读，供复核）

| 脚本 | 作用 |
|---|---|
| `/tmp/dshdiag/minimal.mjs` | 最小复现：`redact()` 吞反斜杠 → JSON 非法 |
| `/tmp/dshdiag/replay.mjs` | 重放全部 33 个 live 会话文件，定位唯一崩溃文件（复现 position 5935） |
| `/tmp/dshdiag/pinpoint2.mjs` | 逐 turn 定位崩溃 turn（turn=4）与肇事 attempt（seq=425） |
| `/tmp/dshdiag/exact.mjs` | 打印 redaction 前后的字节级 diff 与首个分歧点 |
| `/tmp/dshdiag/sim.mjs` | 模拟 nightly 文件遍历顺序 → 崩溃点 + 被阻断的文件数 + archive 层级验证 |
