# Phase 0 · 兼容性报告

结论先行：**按现有约束，本方案可在生产 DSH 0.2.1-rc.3 上实现，但有 4 处硬约束必须先处理，否则会出现"能装上但跑不通"或"跑通了但污染生产桥"**。

---

## 1. 版本矩阵（核实值）

| 组件 | 生产实际值 | 来源 | 风险 |
|---|---|---|---|
| DSH（生产） | **0.2.1-rc.3** | `/opt/dsh-021/node_modules/@deepseek-ai/dsh/package.json`；`ps` 显示桥与 web 都跑这个 bin | — |
| DSH（nvm 全局） | 0.1.0-rc.7 | `dsh --version` | 仅回滚用途；**不要在它上面开发**（API 不同，sessionQuery 等可能缺） |
| cordis | 4.0.5 | `/opt/dsh-021/.../@deepseek-ai/cordis` | 与 ReMe peer `~4.0.4` 兼容 |
| schemastery | 3.18.5 | 同上 | 与 `~3.18.4` / `^3.18.5-alpha.1` 兼容 |
| Node | v22.22.1 | `node -v` | `node:sqlite` 仍标 **experimental** |
| dsh-evolve | 0.8.0 | `~/.dsh/profiles/feishu/node_modules/dsh-evolve/package.json` | 与 v4 日志格式已对齐 |

---

## 2. ReMe 官方 DSH 插件的兼容性（P0 选项的真实结论）

`@agentscope-ai/reme-dsh-plugin@0.1.3` 的 peer 区间（npm registry 核实）：

```
@deepseek-ai/dsh-llm | dsh-tools | dsh-typert-protocol | dsh-client-ui-primitives
    ^0.1.7-rc.2 || ^0.2.0-rc.2 || ^0.2.1-alpha.2 || ^0.2.2-alpha.2
@deepseek-ai/cordis      ~4.0.4 || ^4.0.5-alpha.1 || ~4.0.6-alpha.1
@deepseek-ai/schemastery ~3.18.4 || ^3.18.5-alpha.1 || ~3.18.6-alpha.1
engines.node             ^22.19.0 || >=24.0.0
```

对照我们的环境：

| peer | 我们 | 结论 |
|---|---|---|
| dsh-llm / tools / typert-protocol | 0.2.1-rc.3 | **满足**（`^0.2.0-rc.2` 覆盖 0.2.1 线上的更高预发布） |
| cordis | 4.0.5 | **满足**（`~4.0.4` → <4.1） |
| schemastery | 3.18.5 | **满足** |
| **dsh-client-ui-primitives** | **未安装**（`/opt/dsh-021/node_modules/@deepseek-ai/` 下无此包） | **不满足**，装插件会连带拉入，需评估是否污染生产树 |
| engines.node | v22.22.1 | 满足 |

**README 的"tested releases"清单只列到 0.2.1-rc.2，rc.3 是"区间兼容但未实测"**。同时 README 明确要求：① 需要常驻 ReMe Python 服务（默认 `127.0.0.1:2333`）；② 插件默认接管 daily Dream，必须把 ReMe 侧 `jobs.dream_cron.enabled=false`，否则双调度；③ patch 只能挂一个 `remeMemory` realm，挂两次 service 冲突；④ 通过 DSH 浏览器同源反向代理访问，需要 `X-ReMe-API-Token` 上游注入。

**判断：可以作为隔离 profile 的横向试点，不应作为主线方案**（理由见 02 文档 §4）。若试点，必须：新建独立 `DSH_HOME`（本机有 `.dsh-021-probe` / `.dsh-drill` 的前例），不得直接改 `/root/.dsh/profiles/feishu`。

---

## 3. 四处硬约束（会导致"跑不通"的具体坑）

### C1 · v4 日志的 source 归属：写错就毒化 session

DSH 0.1.7+ 的 session format v4 **拒绝** `source.kind === 'plugin'`；必须写 `{ kind: 'plugin:<name>', form: 'notice', summary: '<一行>' }`。
证据：`dsh-evolve/lib/message-source.js` 头注释（"native v4 admission refuses any message whose source kind is the literal `'plugin'`"），以及历史事故——2026-10-25 生产桥无回复，根因就是旧插件写 v3 source 并毒化持久化。

**对新插件的强制要求**：任何注入（`agent.inject` / `pre-step` 返回 messages）都必须经一个单点模块构造 source，`form: 'notice'` 时必须带 `summary`。不要在多个调用点各自拼 source。

### C2 · 中文全文检索在官方 sessionQuery 里不可用

`dsh-session-query-sqlite` 固定 `tokenize = 'unicode61'`（`lib/index.js:114,144`），连续中文是一个 token，2 字查询匹配不到。
**对策（已验证可行）**：复用 `dsh-evolve/lib/fts.js` 的 `tokenizeBigram` + `encodeToken`（非 ASCII token → `z<hex>`），自己做派生索引。这也是为什么"直接用 sessionQuery 的 searchEvents 做中文关联"行不通——精确读取/过滤可以，**中文语义检索不行**。

### C3 · `node:sqlite` 仍是 experimental

实测可用（`CREATE VIRTUAL TABLE ... USING fts5` 通过，FTS5 编译在内），但会打印 `ExperimentalWarning`，且 API 在 Node 大版本间可能变动。
**对策**：把 sqlite 访问收敛到单一模块（一个文件），升级 Node 时只改这一处；不要把 sqlite 类型泄漏到业务层。若要更保守，可沿用 evolve 的"索引是派生、可随时重建"原则——索引损坏就重建，绝不当唯一真相。

### C4 · 调度：插件内不能开定时器，`flock` 防重入是既有惯例

- dsh-evolve 明确遵守边插件"no `setInterval`"规则（`spec.js:313` 注释："a turn-count stamp, NOT a timer"）。
- 本机既有 cron 用 `flock -n /tmp/xxx.lock` 防重入（`archive-stale-sessions.py` 那条），并有 systemd oneshot + timer 的先例（`fabric-dream.timer` 每 6h）。
- **对策**：学习作业 = `flock -n` + `dsh --profile learning-dream "<prompt>"`（headless 一次性会话）；作业自身崩溃不影响主进程，且每次有独立 session id 便于审计。

---

## 4. 与生产桥共存的风险与隔离方案

飞书桥是**唯一在线入口**，历史上有过"插件毒化 session → 无回复"的事故（D1 事故记录）。因此：

| 风险 | 隔离手段 |
|---|---|
| 新插件异常拖垮主进程 | 学习逻辑**不挂进 feishu profile**；仅在一个只读的 `learning-dream` profile 里跑，读同一 `~/.dsh` 日志、写独立 SQLite |
| 索引文件被两进程同时打开 | sessionQuery "单进程独占一个索引路径"（README 原文）→ 学习作业用自己独立的 derived DB 路径 |
| 记忆写入污染主召回 | Phase 1 全程**影子模式**：学习产物落独立表，不写 evolve 存储；验证期只读对照 |
| 升级/回滚 | 沿用既有策略：`nvm` 全局钉 0.1.0-rc.7 作回滚杠杆；新作业不改 `/opt/dsh-021` |
| 日志被写坏 | **绝不写 session 日志**；只用 `readSession/readEvent` 只读 API |

一项能力必须明确放弃：**在线（同进程）干预**。方案 §3.1 已接受"新知识可能直到下次批处理才进入长期记忆"，本报告确认这一权衡在技术上也是必须的（避免污染主进程、避免 CJK 索引与主检索耦合）。

---

## 5. 其他已核实的兼容性细节

1. **zstd 多帧**：`session.v4.jsonl.zstd` 是多帧压缩，`zstandard.decompress()` 只解第一帧。任何自己写解析器的地方都会踩（本项目 Phase 0 已踩过一次）。用官方 API 可绕开。
2. **tool/result 嵌套层**：文本在 `data.message.content[0].content[0].text`；`data.message.content[0].text` 是空。
3. **compaction**：日志里有 `compaction/start|end|summary`（20/20/12 次），说明长会话会被压缩——学习作业看到的"历史"可能是压缩后的表面，需按 `readSession`（原始日志）而非 `readSurface`（模型表面）取证。
4. **归档会移走文件**：`sessions-archive/` 有 967 个文件、315MB，且 `archive-stale-sessions.py` 每日 04:17 会移走 30 天不活跃 session → 学习检查点必须能容忍"来源被归档/删除"，用 `listSessions` 的 `persisted` 标志判断，不要缓存路径。
5. **context-budget 插件会外置大结果**：`.context-budget/spill/call_*.txt` 是工具结果的溢出文件。学习作业读日志时看到的是**指针**而非全文 → 需要"指针 → 溢出文件"的二级解析（可选，Phase 1 可先跳过，只记指针存在）。

---

## 6. 兼容性结论

| 结论 | 状态 |
|---|---|
| 在 0.2.1-rc.3 上新增只读学习作业 | **可行**，且不需要改 DSH 源码 |
| 复用 `ctx.sessionQuery` 做增量读取 | **可行**（把 `openAt` 从 `never` 改为 `startup` + 真实路径），但只在我们自己的 profile 里开，不动 feishu profile |
| 中文语义检索 | **不可直接用官方 FTS**，需自带 bigram 索引（方案已验证） |
| 注入（若有） | **必须**用 `plugin:<name>` + `form:'notice'` + `summary` |
| ReMe 插件直接装生产 | **不建议**（peer 少一个包、rc.3 未实测、需常驻 Python sidecar、双调度风险） |
| 定时 | **只能用 cron/systemd + flock + headless 会话**，插件内禁 timer |