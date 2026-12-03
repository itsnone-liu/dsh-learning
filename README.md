# DSH-Learning

对应方案：`DSH-Learning：常驻 Agent 自主学习开发方案 v0.1`（2026-12-03）。
**Phase 0 文档已完成；Phase 1 确定性内核已上线（影子模式）；P2-0 学习单位已改为 session**：每日 04:40 由 cron 跑，采集真实工作轨迹 → **按会话**学候选认知 → 只记录"会注入什么"，绝不注入生产会话。

```bash
node --test tests/*.test.mjs     # 78 个用例
bin/dsh-learning nightly         # 采集+影子召回+按 session 学习+晋升+容量治理
bin/dsh-learning backfill --budget 240   # 一次性消化历史积压（session 单位，可重入）
bin/dsh-learning research --seeds 6      # 研究者循环：自主提问、检索历史、形成认知/方法论
bin/dsh-learning topics --research 3     # 主题单位：以"主张"为单位找跨项目证据
bin/dsh-learning curate --all --apply    # 经验归纳：同义条目合并（模型提案、代码执行）
bin/dsh-learning digest --push           # 生成经验清单并推到飞书（每周日 09:00 自动）
bin/dsh-learning status          # 五环节指标 + 验收四问 + 学习状态分布
bin/dsh-learning pause|resume    # 秒级暂停
```

运行记录：[docs/07-phase1-build.md](docs/07-phase1-build.md)（含实测数字与踩坑清单）

## 一页结论

| 问题 | 结论 |
|---|---|
| 生产 DSH 是什么版本？ | **0.2.1-rc.3**（`/opt/dsh-021`）。nvm 里的 0.1.0-rc.7 只是回滚杠杆，**别对着它开发** |
| 日志够不够学？ | **够**。tool/call、tool/result、报错、cwd 变更、审批、子代理、压缩全在日志里（12 个 session / 9921 事件实测）。**不需要新增采集 Hook** |
| 要不要自己解析日志？ | **基本不用**。DSH 自带 `ctx.sessionQuery`（`listSessions/filterEvents/readEvent/searchEvents/traceSession`，SQLite 增量对账），生产里挂着但被 `openAt: never` 关掉了 |
| 现在记忆链路坏在哪？ | **不是"记得不够多"，是"看不见 + 存不下 + 找不回"**。见下文四条硬结论 |
| 开源能直接搬吗？ | 9 个项目全部真实存在、全部 MIT/Apache-2.0（无 copyleft）。**唯一按 DSH 框架写好的 ReMe 插件可作为隔离试点，但不作主线**；真正值得搬的是 4 份提示词/协议 |
| 最小实现多大？ | 一个仓库 + 一个 `learning-dream` profile + 一条 `flock` cron + 5 张 SQLite 表；**不引向量库、不引 GPU、不起第二个常驻进程** |

## 四条硬结论（每条都有实测证据）

1. **提取环节坏了，不是召回环节。** 日志里 87.6% 的字符在工具轨迹（结果 56.2% + 参数 31.4%；两个样本区间 83–89%），而现有后台评审只喂 user/assistant 文本（assistant 仅占 0.7%），且提示词明文禁止记录"用户没说过的内容"（`review.js` `REVIEW_SYSTEM`）。→ 方案 §1 那类"agent 自己摸出任务环境"的知识，**在现有系统里结构上就不可能被学到**。
2. **容量已经爆了，而且已经冻结了写入。** 记忆库 363/400 条（91%），字符 192,668 / 预算 80,000（**241%**），pending 队列 50/50 满。实测：本次审计想写回结论，**连续 3 次 `saved:false` 被丢弃**（imp3 一律 pending，未锚定一律 pending，pending 满即丢弃），只有"用户原话锚定 + imp≤2"能落库。→ 在清理 pending 之前，任何学习都入不了库；这是 Phase 1 的前置条件。
3. **召回是词面 3 条，还被项目域过滤。** `injectCount=3`、`injectMaxChars=1200`，查询就是最后一条用户消息原文，bigram+BM25，无改写无 embedding；2026-10-26 本地补丁按 session cwd 的 basename 过滤其他项目记录。→ "措辞不同、结构相同"的相似经验召回率为 0。
4. **全链路没有"是否被采用 / 是否改善"的信号。** 只有 `injectionCount`。→ 方案 §8 的验收指标目前无法度量，Phase 1 必须自带埋点。

## 文档索引

| 文件 | 内容 |
|---|---|
| [docs/01-interface-map.md](docs/01-interface-map.md) | 版本事实、日志格式与物理路径、`ctx.sessionQuery` 能力全表、hook/service 全表、四种注入通道、调度能力、缺口清单 |
| [docs/02-reuse-audit.md](docs/02-reuse-audit.md) | 本地资产复用（sessionQuery / node:sqlite / evolve bigram / fastembed / agent-fabric）+ 9 个开源项目逐项复用清单与许可证，P0–P4 优先级 |
| [docs/03-compatibility-report.md](docs/03-compatibility-report.md) | 版本矩阵、ReMe 插件 peer 对照（含缺包）、四处硬约束（v4 source / CJK 分词 / sqlite experimental / 禁 timer）、与生产桥隔离方案 |
| [docs/04-minimal-design.md](docs/04-minimal-design.md) | Phase 1 施工蓝本：进程模型、5 张表 schema、Collector/Observer/Associator/Reflector/Curator/Recall/Evaluator、预算、里程碑、明确不做的事、与方案的偏差待裁定 |
| [docs/05-memory-chain-diagnosis.md](docs/05-memory-chain-diagnosis.md) | 记忆链路五环节拆解 + 六类结构性故障（F1–F6）与修复优先级 |
| [docs/06-evidence.md](docs/06-evidence.md) | 全部证据的可复现命令与实测输出；末尾列出"未能核验"的 6 项 |
| [docs/08-next-phase-plan.md](docs/08-next-phase-plan.md) | **Phase 2 对齐稿**：学习单位改 session/chunk、Associator 作为模型自主的研究者循环、insight/methodology 分层与跨 session 佐证闸门、注入 A/B |

## 下一步（需用户裁定）

> 2026-12-03 审阅后，下一步已重排为 P0 Associator + P0 批量经历学习 + P1 注入 + P1 独立 Researcher，设计与验收见 [docs/08-next-phase-plan.md](docs/08-next-phase-plan.md)（含 4 条待裁定）。以下为 Phase 1 立项时的原始三问，保留备查。


1. 是否批准 Phase 1 按 `04-minimal-design.md` 施工（影子模式、不注入、不写 evolve 存储）。
2. `04` 文档 §13 列了 4 处与方案的偏差（注入预算按字符而非 token、Phase 1 就上 embedding、影子期必须产出重复探索基线、cron 时间避让），需确认。
3. 是否要额外做一次 **ReMe 插件在隔离 `DSH_HOME` 的横向试点**（作为对照，不并入主线）。