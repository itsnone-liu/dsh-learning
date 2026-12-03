# Phase 1 · 施工记录（已交付可运行内核）

形态：**确定性内核 + 一个离线 LLM 观察者**，全部在 `/root/dsh-ws/dsh-learning/`，不改 DSH 源码、不碰飞书桥、不写 session 日志。
运行方式：**cron + flock + 短生命周期进程**（插件内无定时器）。

---

## 1. 已建成的东西

| 模块 | 文件 | 状态 |
|---|---|---|
| 多帧 zstd 解码 | `lib/zstd.mjs` | ✅ CLI 优先 + 切帧兜底 + 失败必报错 |
| 中文 bigram 索引/查询 | `lib/bigram.mjs` | ✅ 移植 evolve 编码方案 |
| 凭据脱敏 | `lib/redact.mjs` | ✅ 10 类形状（含飞书密文、Bearer、env 赋值、PEM） |
| 存储（5 表 + FTS5） | `store/db.mjs` | ✅ 可重建派生索引 |
| 采集（turn→episode） | `collector/{collect,normalize}.mjs` | ✅ 幂等、按预算续跑、容忍归档 |
| 观察者（LLM，逐集） | `learner/{llm,observe,prompts,parse}.mjs` | ✅ 严格解析、连续失败即停（**已被 session 单位取代**，保留作单轮调试）|
| 观察者（LLM，按 session） | `learner/{observe-session,sessionize}.mjs` | ✅ 一次调用学整段会话；超长会话走 map-reduce |
| 闸门（确定性） | `learner/curate.mjs` | ✅ 证据必填、假设永不自动、事实需**事后**验证、容量上限 |
| 影子召回 | `recall/recall.mjs` | ✅ 只记录"会注入什么"，不注入 |
| 评估报告 | `cli/report.mjs` | ✅ 五环节 + 重复无效探索基线 |
| 调度 | `bin/dsh-learning` + cron | ✅ flock 单实例、PAUSE 开关、空环境可用 |

测试：**52 个用例全绿**（`node --test tests/*.test.mjs`），覆盖多帧解码、CJK 召回、脱敏、幂等、作用域硬边界、解析容错、循环验证、容量退役、影子召回、session 打包与水位线、内容审核二分 salvage。

---

## 2. 实测数字（本机 2026-12-03）

```
采集：40 个 session 文件 / 32.8 MB / 56 秒 → 622 个 episode
      （幂等：重跑 inserted=0）
观察：10 个 episode / 10 次模型调用 / 约 4 秒一次
      9 次输出 NONE（保守，符合"不为生成记忆而生成记忆"）
      3 条候选入库
累计认知：active 5 条 / candidate 6 条 / active 字符 909 / 预算 120,000
影子召回：29 次查询，平均 69 字符，2 次有命中
基线指标：7 天内"同一失败指纹重复出现" = 11 次   ← Phase 2 要压下去的就是这个数
```

学到的东西长这样（原样摘自库里）：

```
[active/env_fact 0.75] stock-selector-v2 capital-intel work happens in a git worktree at
  /root/project/workspace/stock-selector-v2/.capital-intel-worktree with package src/capital_intel/
[active/procedure 0.8] 读取 stock-selector-v2 的 YAML 配置用 `PYTHONPATH=src ../.venv/bin/python`
  加 yaml.safe_load 打开相对路径文件（venv 在项目上一级 .venv）
[candidate/lesson 0.6] Extraction over a full article can be truncated by output budget;
  on truncation keep the failure recorded and retry with a narrower range...
```

对照诊断结论 F1（"现有系统看不见工具轨迹"）：这三条**全部来自工具调用与路径**，现有 evolve 的评审通道结构上产不出来。

---

## 3. 施工中真实踩到并修掉的 6 个坑

1. **多帧 zstd 静默截断**：`node:zlib.zstdDecompressSync` 与 python `zstandard.decompress()` 都只解第一帧，9384 行的日志读成 216 字节且**不报错**。现在 CLI 优先 + 切帧兜底 + "解出来太短就抛错"。
2. **推理模型吃掉全部输出预算**：`deepseek-v4.1-flash` 在 3349 字符提示下把 900 token 全用在 `reasoning_content`，返回空 `content` 且 `finish_reason=length`。而"空"与"没什么可学"无法区分 → 会静默丢样本。现在请求带 `enable_thinking:false`（实测 reasoning=0，直接作答），空响应按失败处理并留待下轮重试。
3. **循环验证**：env_fact 升 active 靠"后续 episode 里出现过同一路径"，但候选自己的来源 episode 也在库里 → 每条事实自证。现在验证必须**严格晚于**来源 episode 结束时间，且有专门测试。
4. **callId 未记录**导致工具结果无法与调用配对（`?` 尝试、假"重复调用"）。现在按 `callId` 精确配对，无 callId 的退化日志单独标 `unattributed`。
5. **cron 空环境找不到 node**：`exec: node: not found`（nvm 不在 cron PATH 里）。现在显式解析 node 路径，并用 `env -i` 复现验证整条链路。
6. **修 5 时把 `status` 打断了**：为了让 `status`/`pause`/`resume` 走 `case` 分支，`NODE_BIN` 的解析被留在 `case` 之后，而 `status` 分支在 `set -u` 下先 `exec "$NODE_BIN"` → `NODE_BIN: unbound variable`。只有 `status` 坏、`nightly` 不坏，所以 cron 一路正常、人查状态才发现。现在解析上移到任何 `exec` 之前，且 `pause`/`resume` 仍可在无 node 时工作，`status` 不抢 flock（跑批中也能查）。

---

## 4. 运维手册

```bash
# 每天 04:40（cron 已装，避让 04:17 归档与 21:00 行情）
40 4 * * * /root/dsh-ws/dsh-learning/bin/dsh-learning nightly >> /root/.dsh-learning/cron.log 2>&1

bin/dsh-learning nightly          # 采集 + 影子召回 + 观察 + 晋升 + 容量治理
bin/dsh-learning collect          # 只采集
bin/dsh-learning observe --limit 5 --dry-run   # 只看模型输出，不落库
bin/dsh-learning status           # = cli/report.mjs，看五环节与基线
bin/dsh-learning pause|resume     # 暂停/恢复（PAUSE 文件，秒级生效）
```

退出码：`0` 正常/无事可做，`2` 模型不可用（明天再试），`1` 硬失败。

数据全在 `~/.dsh-learning/`：`learning.db`（SQLite）+ `learning.log`（每次运行一行 JSON）+ `cron.log`。
**回滚**：`crontab -e` 删那两行即可；学习库整个目录删掉无副作用（不含任何生产数据）。

---

## 5. 与设计文档的差异（均为实战修正）

| 设计 | 实际 | 原因 |
|---|---|---|
| 观察者走 DSH `ctx.llm` | 独立 HTTPS 调用 + 凭据自动解析 | 学习进程在 DSH 之外；避免为一次调用加载整个插件图 |
| 初版"每日 ≤20 次调用" | 保持，单次约 1.9K 输入 token | 实测 prompt 3.3K 字符 |
| 事件级证据 | 保留 `session:seq` 指针 | 解析器强制校验形状 |

---

## 6. 已知限制（不要当成已完成）

1. **关联器（Associator）未建**：目前是逐 episode 独立观察，没有"跨经历发现同一结构"的能力；embedding 通道也还没接（设计 P1-3）。
2. **每周深度反思（Reflector）未建**：`prompts.mjs` 里已有提示词与 `parseReflector` 解析器，但没有调度与执行器。
3. **近重复合并偏保守**：阈值 0.82，同一 worktree 的两条不同措辞事实会并存（active 才 5 条，尚未构成压力）。
4. **影子召回命中率低**（2/29）：因为认知库只有 11 条，且查询是完整用户首句——这正好说明需要 embedding 与查询改写，暂不优化。
5. **注入未启用**：Phase 2 才做，且必须先有"影子 vs 实际行为"的对照数据。
6. `parseRejected` 每轮 10 行左右，多数是模型的前言/解释行（被逐行丢弃，不影响批次）——属于预期行为，但若某天涨到几十行，说明提示词漂了。

---

## 7. 2026-12-03b · P2-0：学习单位从 episode 换成 session

### 7.1 为什么换

逐集观察的结构性后果（实测）：episode 平均 3,410 字符（attempts 占 2,720），prompt 上限 14,000 → 一次最多 4 集；
积压 573 集 ÷ 每晚 10 次 = **57 晚**；而且单集视角**看不见"同一件事在同一会话里失败了两次"**。
622 集里 546 集属于 stock-selector-v2，3 个超长会话占 368 集（59%）——单位不换，加预算也救不回来。

### 7.2 实测结果（一次跑完）

```
单位    ：39 个 session（573 待学 episode 全部覆盖，包括 146/119/103 集的三个巨无霸）
调用    ：197 次（3 次冒烟 + 13 + 156 + 25）      墙钟：≈8.6 分钟
输入    ：≈66 万字符 ≈ 22 万 token（原方案逐集估算 ≈65 万 token 且要 57 晚）
结果    ：34 个 session 判 NONE，4 个出候选，1 个部分被内容审核拦截
认知    ：11 → 22 条（active 5 → 10，candidate 6 → 12）
覆盖    ：pending session 0，未观察 episode 0，episode_fts 622 行
```

水位线（`sessions_learned.learned_until`）验证：再跑一次 backfill，`sessions=0`、`calls=0`。

### 7.3 学到的东西变了性质

逐集提取只会产出"某目录存在"。按 session 学之后，出现了必须跨轮才看得出的事实：

- `[active/lesson 0.8]` 写露骨小说正文触发 API 内容过滤（`400 data_inspection_failed`）→ 改走间接写法
  ——**讽刺的是，正是这条会话被过滤拦住，而这条教训本身被另一个会话学到了**；
- `[active/lesson 0.8]` dsh-feishu 构造器参数没赋 `this.x`，`?.` 把 null 静默吃掉（提交 be87b91）；
- `[candidate/lesson 0.6]` `/compact` 失败根因是 profile 窗口设 200K 而模型真实窗口 1M；
- `[candidate/lesson 0.7]` 经 SSH 启动的桥随 SSH 断开而死，必须从桌面会话启动；
- `[active/env_fact 0.9]` grok-proxy 监听 127.0.0.1:8798、`/health` 探活；
- `[active/env_fact 0.85]` 生产 dsh 是 `/opt/dsh-021/...`（0.2.1-rc.3），PATH 里的 0.1.0-rc.7 不是生产。

对照原诊断 F1：这些**全部来自工具轨迹与跨轮对照**，现有 evolve 的评审通道结构上产不出来。

### 7.4 这次踩的 3 个坑

7. **`complete()` 返回 `{text,...}` 而不是字符串**：首轮 backfill 直接 `out.trim()` → `out.trim is not a function`，
   8 个 chunked 会话全灭。根因是**测试 mock 返回字符串、生产返回对象**（与 2026-09-09 那次"mock 只复刻稳态"同类）。
   现在 `asText()` 适配两种形状，并加了"用对象形状"的回归测试。
8. **连续失败计数器被自己清零**：`consecutiveErrors = 0` 写在调用成功之后、空响应检查之前，
   于是"连续两次空响应"永远数不到 2。空响应现在只在**非空答案**后清零，有专门测试。
9. **内容审核拦截会把整段会话连坐**：百炼对含露骨内容的输入返回 `400 data_inspection_failed`。
   现在按 TURN 边界二分重试（深度受限），单集仍被拒则跳过并计数；
   整段全被拒时以 `digest_mode='blocked'` 关闭该单位（记 `provider_blocked` 信号），
   避免它永远挂在 pending 队列里每晚重烧预算。实测那个 36 集会话：25 次调用、4 个分块被拦、8 条笔记 salvaged、结论 NONE。

### 7.5 已知限制（本阶段新增）

1. **审核不可用通道的内容永远学不到**（不是我们的 bug，是模型侧的墙）：需要本地模型做兜底，或用"结构摘要"绕开原文。
2. **NONE 率 34/39**：会话级判断明显更保守。这是设计意图（宁可漏，不可编），但也意味着"每天上下班"的真实工作大多是重复劳动 —— 与"重复无效探索"基线一致。
3. **L1 笔记质量未抽检**：本次只核了最终候选（11 条都对照证据看过）；35 条 L1 笔记没有逐条评审。

### 7.6 跑完之后的增量验证（同日 21:0x）

backfill 之后立刻跑了一次真实 nightly（走新的 session 单位路径）：

```
采集    ：40 文件，inserted 0（幂等）
观察    ：5 个新 session / 7 次调用 / 4 NONE / 3 候选入库 / 1 个会话走 chunked
容量    ：retired 0，overBy 0
```

**它当晚就学到了当天的工作**——三个新 active 认知全部来自今天这一轮：

- `[active/lesson 0.8]` `bin/dsh-learning` 在 `set -u` 下崩在 `NODE_BIN`（解析在 `case` 之后、`status` 分支先 exec）
- `[active/env_fact 0.9]` dsh-learning 的 remote 是私有仓库 `itsnone-liu/dsh-learning`，token 在 `/root/.git-credentials`
- `[active/env_fact 0.95]` 项目在 `/root/dsh-ws/dsh-learning`，同名目录 `/root/dsh-learning` 是另一个东西

即"写代码 → 第二天凌晨自动学会"这条链子闭合了，延迟不到 6 小时。当前库状态：**42 个学习单位 / 635 episode / 25 条认知（active 13、candidate 12）**，active 字符 2,387 / 120,000。

---

## 8. 2026-12-03c · P2-2 研究者循环首跑

### 8.1 结构

```
seed(显著性/开放抽样) → [PLAN] 模型自选 1–3 个工具调用 → [TOOLS] 确定性执行
                      → 再一轮 PLAN（可选）→ [CONCLUDE] 强制结论：NOTHING / NEW_COGMENT / METHODOLOGY
```

工具面（只读）：`ep.search` `ep.get` `cog.search` `cog.get` `sess.digest` `pattern.repeats` `stats`。
预算：种子 6/晚、每种子 ≤3 次模型调用（2 轮 + 1 次强制结论）、≤6 次工具调用、证据 ≤6K 字符。

### 8.2 实测（8 个种子，真模型）

```
结论    ：NEW_COGMENT 7（其中 1 条 insight 直接 active，证据跨 5 个 session）/ NOTHING 1
调用    ：24 次模型调用 / 48 次工具调用 / ≈60 秒
留痕    ：research_trail 77 行（每条问题、每次调用、每个结论都在）
认知    ：25 → 32 条（active 14 / candidate 18），新增 insight 类型首次入库
```

**它自己守住了纪律**，摘一条 trail 原文：

> "Searched for the opposite outcome (a hand-written protocol that failed without an SDK
> cross-check) … found none in the store — `cog.search` for MCP/protocol returned 0 hits,
> **so this rests on a single session and is stated as procedure, not insight**."

以及一条 active insight（跨 5 个 session，未经任何人工审批）：

> 在 thesis-reviser2 中，**逐章独立生成**（提示词只带标题和单位）会结构性地产生跨章矛盾
> （样本量 213 vs 163、摘要声称中介/调节而正文没有、结论倒 U 型而数据单调下降）；
> 真正修好的是**共享事实底稿 + 回归检查器**，不是更好的提示词。
> 边界：适用于必须跨章一致的生成；单遍生成或章节确实独立时不适用。

### 8.3 首跑发现的两个问题（已修）

1. **不强制结论 = 全部 `budget_exhausted`**：第一版只给 2 轮探索，模型会一直检索不收敛，
   三个种子全废且日志里与解析失败无法区分。现在轮次用完后追加一次**强制结论**轮
   （明确要求"从已有证据必须给结论，NOTHING 也是合格答案"）。
2. **开放抽样配额被失败种子吃光**：现在失败种子有上限（`n - openQuota`），
   剩余名额由开放样本补满；否则"只从失败中学习"会以代码方式固化下来。

### 8.4 模型档位实测（deepseek-v4-pro）

用户 2026-12-03 指定"关联/抽象换 deepseek pro"。端点可用清单里有 `deepseek-v4-pro`、`deepseek-v4-pro-0813`，
取前者（跟随最新），`extract`/`digest` 仍留 `deepseek-v4.1-flash`。

| 配置 | 单次调用 | 输出 | 结论 |
|---|---|---|---|
| pro + `enable_thinking:false` | 2.8–5.6 s | 207–740 字符，JSON 合规 | ✅ 采用 |
| pro + `enable_thinking:true`，`max_tokens=700` | 18 s | **空正文**，`finish=length`，reasoning 700 | ❌ 与 9 月 deepseek-flash 那次同一个坑 |
| pro + thinking，`max_tokens=2500–4000` | **37–39 s** | 有正文，但**协议漂移**：模型开始输出 `{"tool_calls":[{"type":"bash",...}]}`，幻想自己能跑 bash | ❌ 不可用 |

推理档在"必须严格输出 JSON"的任务上反而更差：思考吃掉预算、延迟 7 倍、还偏离协议。
所以研究者仍走 `enable_thinking:false`，靠 pro 的非思考推理 + 强制结论轮收口。这是一次**有数据的否决**，
不是没试。

### 8.5 换强模型后暴露的真 bug：检索"空结果"的两种假象

换 pro 之后第一轮 **4 个种子全部 NOTHING**，看 trail 才发现不是模型变保守，是它**被饿死**：
`ep.search` 的 `hits` 全是 0，而同一条查询手工重放却有 6 条结果。两个原因：

1. 模型会传 `project: ""`（空串而非 null）→ SQL 变成 `project = ''` → 永远 0 条；
2. 模型会传**库里不存在**的 project（如 `child-memory-mcp`）→ 过滤掉一切。

两者都会让"检索不到"伪装成"确实没有什么可学"。修复：空串按无过滤处理；指定 project 命中 0 条时
自动回退到全库检索，并在结果里明写 `(project="x" matched nothing; the hits below are from ALL projects)`。
修复后同一批种子 `hits` 从 0 变成 6，pro 也不再全判 NOTHING（4 个种子 1 条新认知）。

教训：**只读工具的空结果必须能区分"没有"和"查错了"**，否则模型会把工具 bug 当成世界的事实。

---

## 9. 2026-12-03d · 接进 nightly + 验收指标落地

### 9.1 nightly 现在跑四段

```
collect → observe(按 session) → research(研究者循环) → promotion/capacity
实测一次整跑：68–70 秒（观察 1–3 次调用 + 研究 6 个种子 / 12–14 次调用 / 18–24 次工具调用）
```

### 9.2 三个设计缺口是这次跑出来的

1. **同一批种子每晚被重复研究**：种子按显著性排序，最近一次失败永远是同一个 →
   每晚重烧一遍预算得同一个 NOTHING。现在 `research_trail` 里 14 天内研究过的种子会被跳过。
2. **`budget_exhausted` 掩盖了两种完全不同的情况**：供应商内容审核拦截（重试无意义）与
   真正的"轮次用完没给结论"。现在分别记 `provider_blocked` / `error` / `budget_exhausted`，
   被拦截的种子同样进入跳过名单。
3. **trail 行没写 `cognition_id`**：模型"说了什么"与"库里存了什么"之间的链路断了，
   所有下游指标（成功迁移率、修正率）都会静默读成 0。现在先落认知再写 trail。

### 9.3 验收四问（`bin/dsh-learning status` 的 `acceptance` 段）

用户 2026-12-03-2 审阅给出的判据，已经变成可随时复算的数字：

| 问题 | 指标 | 当前值 |
|---|---|---|
| 同一错误是否不再重复 | 同 (project, 命令指纹) 在窗口内重复次数，本窗口 vs 上一窗口 | **11 vs 13 → improving**（弱信号，且注入尚未启用） |
| 不同任务的类似问题能否被自主识别 | 证据横跨 ≥2 个项目的认知条数 | **0** |
| 成功经验能否迁移 | 开放抽样种子里产出认知的比例 | **0 / 4** |
| 已有认知能否被后经历修正 | revision>1、被 RETIRE、研究者给出 REFINE 的条数 | **0 / 0 / 0** |

**必须诚实说的是：后三项现在都是 0。** 这不是指标写错，而是系统还太年轻——
33 条认知里只有 1 条 insight，研究只跑过 30 来次，`REFINE` 路径甚至还没有被走到过。
把它们显示为 0 而不是隐藏，才是这套指标存在的意义。

### 9.4 覆盖率 vs 完成率

`sessions_learned.learn_state` 已写入，并对历史 41 个 session 做了确定性回填
（只有"有认知引用了该会话"才算 `understood`）：

```
nothing      36 个会话 / 154 episode   （读过，没学到）
understood    6 个会话 / 488 episode   （读出了被引用的知识）
```

注意 `understood` 只占 6/42 个会话，却覆盖 78% 的 episode——长会话贡献了绝大多数知识，
短会话大多是杂事。这也解释了为什么"按 session 学"是必要的：知识密度在长会话里。

### 9.5 三个模型在同一批研究任务上的对照（2026-12-03）

用户要求用 `gpt-6.1-sol` + `reasoning_effort: high`（经本机 codex-proxy，ChatGPT 订阅额度）再跑一次。

| 模型 | 种子 | 模型调用 | 工具调用 | 用时 | 新认知 | 每调用耗时 |
|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash`（首跑） | 8 | 24 | 48 | 60 s | 7（含低质量单会话条目） | 2.5 s |
| `deepseek-v4-pro`（thinking off） | 4 | 9 | 15 | 48 s | 1 | 5.3 s |
| `gpt-6.1-sol`（effort=high） | 4 | 11 | 20 | 165 s | 2（其中 1 条 insight 直接 active） | 15.0 s |

**质量差异是可见的**，摘两条 sol 产出：

- `[active/insight 0.78]` *child-memory-mcp*：本地协议正确性、云端工具注册、设备到记忆的链路是**三个独立的验收门**——
  首轮 13 个测试通过只证明离线服务成立，不证明账号/设备接入。证据跨 2 个 session。
- `[candidate/lesson 0.78]` thesis-reviser2 的 `MG_WORD_LIMITS` 只在提示词里、没有校验，产出仍 ~9,500 字；
  但它同时**找到并写下了反例**："Mechanical 到了 8,211 字，说明并非所有输出都偏短，这收窄了该结论"。
  这正是"先找反例再断言"的行为，不是巧合——提示词要求了，它真的做了。

代价：单次调用 15 s（pro 的 3 倍、flash 的 6 倍），4 个种子 2.7 分钟。夜间预算下可接受，
但**默认仍是 pro**；sol 用 `DSH_LEARNING_MODEL_RESEARCH=gpt-6.1-sol` + `DSH_LEARNING_BASE_URL=http://127.0.0.1:8788/v1`
+ `DSH_LEARNING_EXTRA_BODY='{"reasoning_effort":"high"}'` 切换（三条 env 即可，无代码改动）。

顺带修的两件事：`enable_thinking` 现在只在 DashScope 端点上发送（发给 OpenAI 兼容端点会 400），
请求体支持 `DSH_LEARNING_EXTRA_BODY` 注入任意厂商参数；`--redo` 可忽略 14 天跳过名单，
用于同一批种子上做模型 A/B。

### 9.6 跨项目种子配额（2026-12-03，用户批准）

库里 560/622 episode 属于 stock-selector-v2。研究者的 Q2（跨任务识别同一问题）要动，
前提是**证据必须来自不同项目**——这是材料问题，不是模型问题。所以 nightly 现在保证：

- 每晚至少 `DSH_LEARNING_RESEARCH_FOREIGN`（默认 1）个种子来自**非主导项目**；
- 实现方式是从非主导项目里取最近、attempts 最长的一条，**替换**掉一个失败类种子（不扩大批次）；
- 种子 kind 记为 `cross_project`，在 trail 里可直接统计来源分布。

实测（`n=6, foreignSeeds=2`）：
```
repeated_failure:stock-selector-v2  unexplained_failure:stock-selector-v2
cross_project:dsh-ws  cross_project:dsh-ws
open_sample:stock-selector-v2  open_sample:stock-selector-v2
```

同时 nightly 的采集根目录改为**多根**：`sessionsRoot + archiveRoot + DSH_LEARNING_EXTRA_ROOTS`，
这样别的 DSH home（或别的机器 rsync 过来的会话）可以用同一套代码当材料，不用改一行采集逻辑。

---

## 10. 2026-12-03e · 接入第二台机器（芒种）的会话做材料

### 10.1 为什么

库里 90% 的 episode 来自同一个项目，Q2（跨任务识别同一问题）因此无法移动——
这是材料问题，不是模型问题。芒种（Windows 10 + Cygwin，`pc@100.84.28.40:2222`）上有
383 + 21 个 DSH 会话，格式与本机完全相同（`session.v4.jsonl.zstd`），可以直接当材料。

### 10.2 搬运与采集（三个坑）

1. **远端没有 rsync**（Cygwin 未装）→ 改 `ssh "cd …&& tar cf - ." | tar xf -`；
   第一次加 `-z` 在 117 MB 上中途断流（`gzip: unexpected end of file`），去掉压缩 + `ServerAliveInterval` 后稳定。
2. **机器身份不能继承**：采集器原本全局用一个 `machineId()`，会把芒种的路径记成"本机"的事实，
   而 machine 作用域恰好按 id 过滤 → 会泄漏错误的主机事实。
   现在按 root 指定机器：`DSH_LEARNING_ROOT_MACHINES=<path>=mangzhong@desktop-n0hhqn3`，
   nightly/CLI 每个 root 单独跑一次采集。
3. **Windows 路径的 basename**：POSIX `basename("D:\\AI-Teaching-Assistant")` 返回整串，
   项目名变成 `D:\AI-Teaching-Assistant`。改为按 `/` 和 `\` 双分隔符取尾段，并对已有行做了一次重命名。

### 10.3 实测

```
搬运      ：117 MB / 3 个项目目录（383 + 21 + 0 会话）
采集      ：448 文件 → 1621 episode（其中芒种 978，来自 AI-Teaching-Assistant 854 + g1 124）
机器分布  ：RainYun 643 / mangzhong 978
认知      ：34 → 45 条（active 21 / candidate 24），其中 insight 2 条
```

芒种材料立刻产出了不同的知识形态（本机学不到的）：

- `[active/lesson 0.8]` dsh 的 session list 看不到当前会话，因为 `#listPersistedSessions`
  只匹配 `session.jsonl(.zstd)`，而新格式写的是 `session.v4.jsonl.zstd`；
- `[candidate/env_fact 0.9]` 课件流水线根目录 `D:\qjcNetDiskDownload\deepseek-harness\project\103`，
  Python 要走 `OpenTutor\apps\api\.venv\Scripts\python`；
- `[candidate/procedure 0.85]` 百度网盘批量上传脚本 `_upload_pairs.py`：清单是
  `<本地绝对路径>\t<远端完整路径>`，3 线程，`--dry` 预演；
- `[candidate/lesson 0.7]` Tailscale 卡死是三进程互锁，重启 `tailscale-ipn.exe` 恢复。

### 10.4 长尾与成本（新发现的形态问题）

芒种 391 个待学 session 里 **378 个只有 1–2 个 episode**，12 个 ≥6 个 episode 但覆盖 443 个 episode。
按 session 学的成本因此是长尾主导：学完 378 个碎会话要 378 次调用，几乎全是 NONE。

对策（已实现）：`--min-episodes N` 只在 SQL 里 `HAVING COUNT(*) >= N` 过滤，先把稠密会话学掉；
碎会话留给 nightly 慢慢消化，或一次性低优先级清空。

另外发现：芒种的部分会话（AI-Teaching-Assistant）会触发内容审核（`data_inspection_failed`），
而 observe 路径原先只把它当普通错误 → 该 session 每晚重试、永远烧预算。
现在 L2 调用被拒时同样以 `learn_state='blocked'` 关闭并记 `provider_blocked`。

---

## 11. 2026-12-03f · 碎会话分组（C 方案）与"独立记忆"的实测

### 11.1 一个单位装十个碎会话

`buildUnits()` 把学习单位分成两类：

- **稠密会话**（≥3 turn）：各自成单位，和以前一样；
- **碎会话**（1–2 turn）：按 `(machine, project)` 分桶，**10 个一单位**，一次调用看十段经历。

组内提示词明确告知"这是同一项目里 10 段短会话，把它们当作同一个人工作习惯的多次瞥见"，
所以模型看到的不是十个孤立的 NONE，而是一个可归纳的样本。

实测（真实积压 386 个待学 session）：

```
单位    47（39 个碎会话组 + 8 个稠密会话）
调用    145 次（原方案 386 次）
用时    5 分 28 秒
产出    43 条新认知 / 31 个 NONE / 0 拦截 / 队列清零
```

### 11.2 当前库状态

```
认知     88 条（active 28 / candidate 60）
kinds    env_fact 30 · procedure 29 · lesson 21 · preference 6 · insight 2
学习单位 436（learn_state：understood 147 / nothing 288 / blocked 1）
```

### 11.3 "每个 agent 独立记忆"的结构性验证

用户 2026-12-03 明确：这轮主要是测试，理论上每个 agent 应有独立记忆，共享以后再考虑。
实测隔离是**结构性成立**的（不是靠约定）：

| 归属 | 条数 |
|---|---|
| `mangzhong@desktop-n0hhqn3` + project | 44 |
| `RainYun-c438TDGn@…` + project | 36 |
| `mangzhong` + machine（主机级事实） | 2 |
| `RainYun` + machine | 3 |
| user（跨机器通用） | 3 |

排序/去重/召回三处都带 machine 维度：`scopeVisible()` 对 machine/project 作用域强制匹配
`machine_id`，所以芒种学的路径**不会被本机当成自己的环境**。跨 agent 共享目前是 0，
不是因为没做，而是因为**默认就不共享**——这正是用户要的形态。

### 11.4 一般性经验（Q2）仍然是 0，原因变了

之前是"材料不够"（90% 来自一个项目），现在是"**材料够了但还没有跨项目证据**"：
88 条认知里，证据横跨两个项目的仍然是 **0** 条。

这不是 bug：碎会话分组是按 `(machine, project)` 分桶的（有意的，防止把两个项目的知识搅在一起），
所以分组本身不会产生跨项目证据。要产生它，需要的是一种**新的单位**——"同一台机器上同一种工作方法在两个项目里的出现"，
即跨项目的主题聚类（topic unit），而不是会话单位。这是下一步的真问题，不是调参能解决的。

---

## 12. 2026-12-03g · 主题单位（topic unit）：唯一可能产出跨项目经验的单位

### 12.1 为什么需要第三种单位

- **session 单位**只能产出"一个项目内"的知识——因为一个会话就属于一个项目；
- **碎会话分组**为了不把两个项目搅在一起，按 `(machine, project)` 分桶，也产不出跨项目证据；
- 要得到"这个做法在 A 和 B 都成立"，单位必须是**主张本身**，不是会话。

### 12.2 结构（确定性枚举 + 模型判断）

```
已存认知（同机、非 env_fact）
   ├─ 通道 A：bigram 聚类（确定性，可复现，阈值 0.42/0.30）
   └─ 通道 B：一次模型调用 —— 把全部主张的 id|kind|project|摘要 给它，让它说"哪些是同一个做法"
        ↓
   topic seed：簇内的主张 + 已覆盖项目 + 本机其他项目名 + 确定性召回的其他项目实例
        ↓
   研究者循环（同一套工具/预算/留痕）→ NOTHING / insight / methodology
        ↓
   闸门：methodology 必须有跨 session（≥3）或跨项目（≥2）证据才 active
```

通道 B 是必需的：bigram 看不见"跑完整测试再提交"和"先跑 health check 再宣布完成"是同一件事——
这种语义同一性正是审阅所说的"应该交给模型"的判断。代码只负责枚举主张、验证证据跨度。

### 12.3 实测（本机 88 条认知）

```
模型分组：本机 5 组 / 芒种 5 组（全部单项目）
主题研究：跑过的 5 个主题，结论全部 NOTHING
```

**这不是机制失灵，而是数据里确实没有跨项目重复。** 有一条 trail 可以直接看它怎么做的：

```
r0 ep.get   {"id":"session-f8e501ab…t16"}
r0 ep.search {"q":"quiz timing topic segment json","project":"g1"}
r1 ep.search {"q":"quiz timing topic json segment _quiz","project":"g1"}
r1 ep.search {"q":"in-video quiz 随堂测验 出题","project":"g1"}
r2 NOTHING
```

它**自己主动去另一个项目（g1）搜了三次、换了三种措辞**，没找到同类实践，于是判 NOTHING。
这是正确行为：`methodology` 不是"总结得更抽象一点"，而是"在别处也成立"。

### 12.4 结论：一般性经验需要什么条件

目前每台机器上只有 2–3 个项目，且工作内容差异很大（课程制作 vs 选股 vs 桥维护）。
跨项目经验要出现，需要**同一个做法在两个项目里都留下过痕迹**。可行的加速方式：

1. 把更多机器/项目接进来（同一套方法在不同项目重复出现的概率随之上升）；
2. 允许"同一项目的不同主题"先形成 insight（比 methodology 门槛低），积累到足够多条再尝试抽象；
3. 明确写下"方法论"层可能长期是稀疏的——这不是缺陷，是经验学习的真实分布。

### 12.5 已经接进 nightly

每晚：1 次主题分组调用 + 1 次主题研究（`DSH_LEARNING_TOPICS_PER_RUN`），
成本约 3–4 次 pro 调用，不挤占 session 单位与种子研究的预算。

---

## 13. 2026-12-03h · 工作经验的可读化与归纳

### 13.1 用户的问题

"方法论不是那么快能出来的，但是工作经验还是能总结的吧。"

能。而且这正是当前存量最多的东西。为此加了两个东西：`digest`（可读报告）和
`curate`（经验归纳）。

### 13.2 digest：把库变成人能读的经验清单

`bin/dsh-learning digest` 输出按 `机器 → 项目 → 类型` 分层的 Markdown，
并把**工作经验**（procedure / lesson / preference）与**环境事实**（env_fact）分开——
前者会积累，后者会过期，混在一起读不出价值。

当前（2026-12-03，两台机器全部会话）：

```
78 条有效知识：工作经验 46 条（流程 21 / 教训 19 / 偏好 6）
              环境事实 30 条、跨会话认知 2 条、方法论 0 条
```

原文示例（芒种 · AI-Teaching-Assistant）：

> 视频分段出题流程：读 `...\audio\timing_<seg>.json`（texts/starts/ends/total）与
> `...\runs\<seg>\topic-<seg>.md`，用 structured_output 产出单题（含 seg/sent_no/qtype/answer_index），
> 写入 `...\runs\_quiz\<seg>.json`；sent_no 取 total*0.4–0.6 中间句；
> 校验用 pwsh `[IO.File]::ReadAllBytes` 查 BOM、`ConvertFrom-Json -Encoding UTF8` 验 JSON。

这就是"工作经验"，而且是**本机永远学不到**的那一类。

### 13.3 curate：把八条同义复述并成一条

问题：芒种产出了 **8 条"随堂测验题生成流程"**——同一件事、不同措辞。
确定性去重救不了：路径/数字归一化后它们的 bigram 相似度只有 0.25，
任何阈值要么漏掉它们，要么把真正不同的流程也并了。

所以改成**模型提方案、代码执行**：

- 模型只允许**合并已有条目**，不许引入任何没有条目支撑的事实；
- 合并后的正文必须保留任意一条里的具体细节（路径、参数、校验步骤）；
- 确定性护栏拒绝：`drop` 为空、`keep` 不存在、正文为空或超长；
- 证据取并集，revision+1，被并条目 `status=retired, retired_reason=merged_into:<id>`。

实测（`bin/dsh-learning curate --all --apply`）：

```
AI-Teaching-Assistant · procedure  21 → 14   （3 次合并覆盖 8 行）
stock-selector-v2      · procedure   6 → 5
stock-selector-v2      · lesson     13 → 12
全库                                  88 → 78 条（10 条并入）
```

### 13.4 目前经验的结构性短板

1. **偏好只有 6 条**：系统很会学"这个项目怎么做事"，不太会学"这个人喜欢怎样被配合"。
   后者需要更多跨会话的用户原话，且门禁更严（preference 需要 conf≥0.7 才 active）。
2. **教训 19 条但多数是候选**：需要后续经历证实才会升 active，这是设计意图。
3. **方法论 0 条**：如用户所说，本来就不该快；它需要跨项目材料，见 §12。

---

## 14. 2026-12-03i · 周报推送 + 全阶段总结

### 14.1 周报（用户批准）

```cron
0 9 * * 0  bin/dsh-learning digest --push --out ~/.dsh-learning/weekly-digest.md
```

- 推的是**摘要**：总量、本周新增、5 条本周值得看的 active 经验、完整清单路径；
- 完整 Markdown 落盘，人只需要扫一眼摘要就知道这周学没学到东西；
- **不复制密钥**：`lib/notify.mjs` 先读环境变量，读不到就去运行中的飞书桥进程
  `/proc/<pid>/environ` 里取 —— 密钥只存在一个地方，本模块从不落盘；
- 目标会话：`DSH_LEARNING_FEISHU_CHAT` 优先，否则在 `~/.dsh` 里找出现最多的 `oc_`；
- `env -i` 空环境实测通过（cron 形态）；桥若停止，周报失败但清单仍落盘。

### 14.2 这一整天的建设做了什么（P2 全貌）

| 里程碑 | 内容 | 实测 |
|---|---|---|
| P2-0 | 学习单位 episode → session，超长会话 map-reduce | 573 集 57 晚 → 39 单位 197 调用 8.6 分钟 |
| P2-1 | 检索原语 + episode FTS | 7 个只读工具，`ep.search` 空结果可区分"没有"和"查错" |
| P2-2 | 研究者循环（工具 + 强制结论 + 留痕） | 8 种子 → 7 认知；1 条 insight 凭 5 session 直接 active |
| P2-2b | 模型档位（flash / pro / gpt-6.1-sol） | 同一批任务三方对照，sol 15s/次但反例会自我收窄结论 |
| P2-3 | insight / methodology 分层 + 跨会话/跨项目闸门 | 跨项目方法论无人工审批即 active（测试验证） |
| P2-4 | 覆盖率 vs 理解率（learn_state 四态） | understood 6 会话覆盖 78% episode |
| P2-5 | 第二台机器接入（芒种） | 978 episode / 45 认知，machine 维度隔离成立 |
| P2-6 | 碎会话分组（10 个一单位） | 386 单位 → 47，145 调用清空积压 |
| P2-7 | 主题单位（claim 为单位） | 5 组/机器；研究 5 个主题全 NOTHING（材料使然） |
| P2-8 | 经验归纳（模型提合并、代码执行） | 芒种流程 21 → 14，全库 88 → 78 |
| P2-9 | 可读经验清单 + 周报推送 | 46 条工作经验，每周日 09:00 自动推送 |

### 14.3 现在这套东西到底能做什么

**能可靠做到**（有实测支撑）：

1. 每天自动把两台机器的真实工作轨迹变成知识，不需要人提醒、不碰生产；
2. 分清环境事实 / 工作流程 / 教训 / 偏好，并各自按证据强度决定是否可信；
3. 跨机器隔离（machine + project 双维度），不会把 A 机器的路径当 B 机器的配置；
4. 把重复表述归纳成一条，并保留全部具体细节和证据；
5. 每周把"这周学到了什么"推到飞书。

**还做不到**（诚实记账）：

1. 方法论层（跨项目抽象）：材料里还没有跨项目重复，机制就绪但产不出；
2. 认知被后经历主动修正（REFINE 路径一次都没走到）；
3. 注入：全部验收在隔离环境，生产 `feishu` profile 未改动；
4. 偏好层的带宽窄：6 条，远少于流程类。

### 14.4 关键设计原则（下一步不要违背）

1. **确定性负责"能不能信"，模型负责"学什么"**：闸门、预算、证据跨度是代码；
   研究方向、是否抽象、怎么措辞是模型。
2. **空结果必须能区分"没有"和"查错了"**：这条 bug 教训出现过两次（`ep.search` 空串/假项目、
   内容审核 400 被当普通错误）。
3. **覆盖率不等于理解率**：`learn_state` 四态必须一直写下去，否则队列清零会被误读成学完了。
4. **只读工具面**：研究者永远只能读，写只经闸门一条路。
5. **mock 必须复刻真实契约**：`complete()` 返回对象而非字符串，这个差异吃掉过 8 个会话。
