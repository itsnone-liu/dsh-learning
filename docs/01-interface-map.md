# Phase 0 · DSH 接口映射

审计对象：本机生产 DSH（`/opt/dsh-021`），非 nvm 里的旧版。
审计时间：2026-12-03。所有版本号、文件路径、hook 名均取自实际安装物，未使用文档推测。

---

## 1. 版本事实（先纠正一个陷阱）

本机同时存在两套 DSH 安装，**必须区分**，否则整个方案会对着错误的 API 写：

| 安装位置 | 版本 | 用途 | 证据 |
|---|---|---|---|
| `/opt/dsh-021/node_modules/.bin/dsh` | **0.2.1-rc.3** | **生产**：飞书桥 `dsh --profile feishu`、`dsh web`（PID 2242678 / 1982550 在跑） | `ps aux`；`/opt/dsh-021/node_modules/@deepseek-ai/dsh/package.json` |
| `~/.nvm/.../bin/dsh` | 0.1.0-rc.7 | 回滚杠杆，非生产 | `dsh --version` |

`/opt/dsh-021` 内核心包版本（307 包同版本，逐包核对）：

```
dsh 0.2.1-rc.3 / dsh-base / dsh-llm / dsh-tools / dsh-session / dsh-agent = 0.2.1-rc.3
@deepseek-ai/cordis = 4.0.5
@deepseek-ai/schemastery = 3.18.5
Node = v22.22.1
```

**已装插件（生产 feishu profile）**：
- `dsh-evolve@0.8.0`（git 分发，`~/.dsh/profiles/feishu/node_modules/dsh-evolve`）
- `@jinshuxuan/dsh-context-budget`（工具结果外置，`tools/post-execute` 钩子）
- `dsh-feishu` 桥（本地路径 `/root/dsh-ws/dsh-feishu/src/index.js`，`cordis.patch.yml` 里按相对路径挂载）

---

## 2. 会话持久化：比方案假设的更完整

### 2.1 物理格式

- 根目录：`~/.dsh/sessions/<cwd-slug>/<sessionId>/session.v4.jsonl.zstd`
- 编码：**JSONL，zstd 多帧压缩**（注意：`zstandard` 的一次性 `decompress()` 只解第一帧，会误判"文件只有 1 条事件"；必须用 `zstdcat` 或流式 reader）
- 归档：`~/.dsh/sessions-archive/<批次>/...`（当前 27MB 活跃 + 315MB 归档，41 个活跃 session 目录 + 967 个归档文件）
- 配置来源：`dsh --profile feishu --dump-config` → `session-persistence-jsonl: root: dshHomePath('sessions')`

### 2.2 事件类型与实际内容（实测 12 个活跃 session，9921 事件）

```
6392  tool/call        6390  tool/result      6196  step/start
6193  step/end         6174  assistant/message 4364  job/registered
1641  agent/inbox/spliced  1603 user/message   623  turn/start / turn/end
153   todo/write       101  request/header     63  approval/asked|decided
55    session/title    47   sandbox/mode       19  subagent/descriptor
20    compaction/summary   13  working-directory/change
```

**关键结论：轨迹是完整的**——工具名、参数、结果、是否报错、cwd 变更、审批、子代理、目标变更、压缩摘要全在日志里。方案 §5.1 担心的"日志缺少工具轨迹需加采集 Hook"**不成立**，不需要 Collector Hook。

单条 `tool/call` / `tool/result` 形状（实测）：

```json
{"type":"tool/call","seq":19,"time":...,"data":{"turn":1,"step":1,
  "callId":"call_...","name":"bash","arguments":"{\"description\":...,\"command\":...}"}}

{"type":"tool/result","seq":22,"time":...,"data":{"turn":1,"step":1,
  "message":{"role":"tool","source":{"kind":"tool","callId":"call_..."},
    "content":[{"type":"tool-result","toolCallId":"call_...",
      "content":[{"type":"text","text":"..."}],"isError":false}]},
  "meta":{"cwd":"/root/dsh-ws/ai-passport-hardware"}}}
```

**注意嵌套层级**：结果文本在 `data.message.content[0].content[0].text`，不是 `data.message.content[0].text`。写提取器时这是第一个会踩的坑（dsh-evolve 自己的 `session/event` 处理也只取 `content[0]`，因此它的 skill-usage 识别才需要额外假设）。

### 2.3 内容体量构成（实测 6 个 10–60 万字节 session，2349 事件；脚本 `measure_composition.py`）

| 部分 | 字符数 | 占比 |
|---|---|---|
| tool/result 文本 | 609,407 | **56.2%** |
| tool/call 参数 | 340,274 | 31.4% |
| user/message 文本 | 129,054 | 11.9% |
| assistant/message 文本 | 5,512 | **0.5%** |

**这条数据是整份方案的立论基础**：agent 的价值信息（去了哪、试了什么、失败在哪、最后怎么成的）有 **87.6%** 在工具轨迹里（另一样本 82.6%，区间 83–89%），而现有记忆系统的输入里 **一点都没有**。

---

## 3. 官方已有接口：`ctx.sessionQuery`（本方案最大的复用点）

DSH **已经自带**一套文档化的会话历史查询服务，我们不需要自己解析 zstd：

- 服务基类：`@deepseek-ai/dsh-session-query`（`ctx.sessionQuery`）
- 具体后端：`@deepseek-ai/dsh-session-query-sqlite`（SQLite **FTS5** + 增量对账）
- 生产 profile 里**已挂载但被关掉**：

```yaml
- id: session-query-sqlite
  name: '@deepseek-ai/dsh-session-query-sqlite'
  config:
    path: ':memory:'
    openAt: never        # ← 全文检索被禁用；精确读取/过滤/trace 仍可用
```

### 3.1 能力清单（读自 `lib/types/index.d.ts`）

| 方法 | 返回 | 对方案的意义 |
|---|---|---|
| `listSessions()` | 全部逻辑 session（新→旧）+ `live`/`persisted` 标志 | Collector 的入口，无需自己扫目录 |
| `readSession(id)` | 完整、可回放校验的原始事件日志 | 精确轨迹（比 zstd 裸读安全） |
| `listEvents(id)` | 轻量事件记录（无 body） | 低成本枚举，先看形状再取正文 |
| `filterSessions(filters)` | 按 id / cwd / createdAt 区间 / parent / 可用性过滤 | **增量学习的分页游标**（按 createdAt > 检查点） |
| `filterEvents(id, filters)` | 按 seq/time 区间、type、surface、**字面文本** 过滤 | 只取需要的类型（如 tool/call + tool/result） |
| `readEvent(request)` | 单事件全文 + 前后有界原始窗口 | 有界取正文，避免整篇载入 |
| `searchSessions/searchEvents` | FTS5 检索分页 + `snippet`（240 字） | Associator 的候选召回 |
| `traceSession(id)` / `traceEvent` | 祖先链 + 递归子代 / 事件替换与来源引用 | 子代理与 fork 关系，方案没提但很有用 |

后端生命周期（读自 sqlite README）：**增量对账**——每次搜索先比对"每 session 的 revision 与已索引行"，**只读新增或变更的日志**，然后一个事务提交；未变化的重开"读零字节"。这正好是方案 §3.1「处理自上次成功检查点以来的新增经历」的现成实现。

### 3.2 已核实的限制

1. **CJK 分词不可用**：`tokenize = 'unicode61'`（`lib/index.js:114,144`），连续中文会被当成**一个 token**，2 字查询（"课件"）匹配不到"做课件视频"。→ 中文语义检索**不能**依赖它，需要自己的 bigram 索引（现成实现见 §5）。
2. `path: ':memory:'` 是进程内临时索引，进程退出即丢；要持久化必须给真实路径（README 明确要求"不要把路径指向 session-persistence 数据库"，用独立 derived DB）。
3. 单进程独占一个索引路径（"exactly one service in one process owns a derived-index path"）→ **学习进程与工作进程不能共用同一个索引文件**。
4. 游标绑定 generation，语料变化会导致 `SESSION_QUERY_STALE_CURSOR`，要整轮重试。

---

## 4. 插件接口：hook 与 service 全表

插件形态：Cordis 插件，`export const inject = [...]` + `export async function apply(ctx, config)`。生产里 dsh-evolve 即此形态（`index.js:143`）。

### 4.1 可用的 hook（`@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts`）

| Hook | 模式 | payload | 学习系统用途 |
|---|---|---|---|
| `agent/session-start` | emit | `{agent, source}` | 会话语义召回（**目前 evolve 未用**）；`agent.inject()` 可塞上下文 |
| `agent/pre-step` | **waterfall** | `{agent, messages, turn, step, signal}`，`next()` → `{kind:'enter', messages}` | **按步召回注入**（evolve 的注入就在这里）；可替换本步消息 |
| `agent/request` | waterfall | `{agent, turn, step, signal}` → `LlmCallConfig` | 可切模型/provider（学习任务钉 Flash 级模型） |
| `agent/request-error` | waterfall | `{...failure, retryPolicy}` | 失败归因素材 |
| `agent/turn-stopping` | serial | `{agent, turn, signal}` | 轮末边界（比 turn/end 更早，可否决/steer） |
| `agent/error` | emit | `{agent, turn, step, error}` | 错误指纹 → 同类错误重复计数（evolve 已用） |
| `agent/inbox/inserted|claimed|discarded` | emit | `{agent, message, [turn]}` | 外部消息进入通道 |
| `session/event` | emit | `(session, event)`，event 即上文所有 `type` | **轨迹旁路采集/使用埋点**（evolve 的重度用法） |

### 4.2 可注入的 service

| service | 提供方 | 用途 |
|---|---|---|
| `tools` | dsh-tools | 注册只读研究工具（`search_experiences` 等） |
| `llm` | dsh-llm | 辅助 LLM 调用 `ctx.llm.stream()`（**离线反思用这条，不碰主对话 prompt cache**） |
| `systemPrompt` | dsh-system-prompt | 追加系统提示片段（技能目录注入走这里） |
| `storageDomain` / `storage` | dsh-storage(-domain/-json) | JSON 域存储（evolve 的记忆库就是它） |
| `sessions` | dsh-api-session-controller | 活跃 session 对象 |
| `sessionQuery` | dsh-session-query(-sqlite) | 历史查询（见 §3） |
| `agents` | dsh-agent | `ctx.get('agents').currentInitiator()` 取当前 agent |

### 4.3 四种"把知识送进模型"的通道（按侵入性排序）

1. **`systemPrompt` 追加**：每轮常驻，token 成本固定，最贵。
2. **`agent/session-start` + `agent.inject()`**：一会话一次，适合"任务环境/项目位置"这类开场事实。
3. **`agent/pre-step` 返回 `messages`**：每步一次，可按语义相关度动态注入（evolve 当前：最多 3 条 / 1200 字符）。
4. **注册工具（拉模式）**：模型自己查，零常驻成本，但依赖模型主动性（方案 §1 明确"不依赖工作 agent 自觉调用"→ 只能做补充通道）。

evolve 的实际用法：通道 3（步骤级召回，`index.js:1379`）+ 通道 2 的变体（`turn/start` 时 `agent.inject` 长期偏好快照，`index.js:1471`）+ 通道 1 无关 + 工具若干。

---

## 5. 调度能力：没有"内部定时器"，但有系统级 cron

- 生产机上 **crontab 与 systemd timer 都在用**（`ci-data-refresh.timer`、`fabric-dream.timer` 每 6h 打 `POST /api/dream`、`dsh 会话归档` 每日 04:17 用 `flock -n` 防重入）。
- 先例脚本：`/root/dsh-lab/archive-stale-sessions.py`（Python 直接读 session 目录做维护）→ 说明"离线读日志的独立进程"在本机是既有模式。
- **headless 一次性会话**：`dsh --profile headless "<task>"` = 起独立进程、独立 session、独立日志、跑完退出（`dsh --help` 自带示例）。
- dsh-evolve 明确遵守插件"**不要 setInterval**"的边插件规则（`spec.js` 注释："a turn-count stamp, NOT a timer"）。

→ 方案 §3 的"每日离线批处理"应当实现为 **cron/systemd 触发 `dsh --profile learning-dream <prompt>` 的短生命周期作业**，而不是插件内定时器。这与 Letta 的 `letta dream <dir>` 形态一致。

---

## 6. 缺口清单（现有接口做不到的部分）

| 缺口 | 说明 | 严重度 |
|---|---|---|
| 无"机器"维度 | evolve 的记忆只有 `scope: user|project` + `project`(cwd basename)，**没有 machine_id**。跨机知识必然串味 | 高（方案 §5.6 明确要求"环境事实须限定机器和项目"） |
| 无 embedding 通道 | evolve 召回 = bigram-Jaccard + FTS5 BM25 的 RRF，纯词面 | 高（"表面语义不同、结构相同"的关联做不了） |
| 无跨项目可见性策略 | 2026-10-26 本地补丁把注入按"session 创建 cwd 的 basename"过滤项目域记录（`index.js:191` `projectKeyOfCarrier`；`store.js:591`），其他项目的 project 记录**不注入**；`user` 域全局可见 | 高（"这个环境里还有什么项目"这类知识无处安放） |
| 无经验/轨迹数据模型 | 记忆是"一条结论"，没有 objective/attempts/result/evidence_refs 结构化 | 高（无法做成败对比、无法归因） |
| 无版本/取代链 | 只有 `supersedes` 语义缺失；`memory_forget` 是软删 | 中 |
| 无成本/预算计量 | 只有 injectionCount，没有 token 记账 | 中 |
| sessionQuery 中文检索不可用 | unicode61 无 CJK 分词 | 中（可用自有 bigram 索引绕过） |
| 无"反事实/反例"字段 | 方案 §5.6 要 `counterexamples`，现存储无此字段 | 低 |

---

## 7. 接口映射结论（结论先行）

1. **不需要新写 Collector Hook**：会话日志已完整落盘，且官方 `ctx.sessionQuery` 提供增量对账 + 有界读取 + 关系 trace。
2. **不需要新写存储引擎**：`node:sqlite`（Node 22.22.1 内置，**FTS5 已实测可用**）足够承载 Experience Store；JSON 域存储留给轻量认知索引。
3. **必须自建的三样**：① 中文 bigram 索引（复用 evolve `fts.js`/`search.js` 的编码方案）；② 经验/认知数据模型（含 machine 维度、证据引用、版本链）；③ 离线反思作业与预算闸门。
4. **绝不能在插件里开定时器**，调度交给 cron/systemd + 短生命周期 headless 会话。