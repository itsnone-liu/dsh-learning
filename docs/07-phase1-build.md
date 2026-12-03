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
| 观察者（LLM） | `learner/{llm,observe,prompts,parse}.mjs` | ✅ 严格解析、连续失败即停 |
| 闸门（确定性） | `learner/curate.mjs` | ✅ 证据必填、假设永不自动、事实需**事后**验证、容量上限 |
| 影子召回 | `recall/recall.mjs` | ✅ 只记录"会注入什么"，不注入 |
| 评估报告 | `cli/report.mjs` | ✅ 五环节 + 重复无效探索基线 |
| 调度 | `bin/dsh-learning` + cron | ✅ flock 单实例、PAUSE 开关、空环境可用 |

测试：**35 个用例全绿**（`node --test tests/*.test.mjs`），覆盖多帧解码、CJK 召回、脱敏、幂等、作用域硬边界、解析容错、循环验证、容量退役、影子召回。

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