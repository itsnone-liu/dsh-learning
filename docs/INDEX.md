# dsh-learning 文档索引

**体系 A**：让常驻 Agent 通过持续经历、长期认知、自主召回和反思能力，
逐渐改变自己的认识和解决问题的方式。

**当前状态（2026-12-10）**：**第一阶段结案**，转入生产观察。
见 [`30-phase1-closeout.md`](./30-phase1-closeout.md)。

---

## 怎么读

| 你想知道的 | 读哪篇 |
|---|---|
| **整体状态 / 做到了什么 / 没做到什么** | **[30-phase1-closeout.md](./30-phase1-closeout.md)** |
| 系统 A 是什么、为什么这么设计 | 05 → 07 → 12 → 14 |
| 记忆的接口与数据流 | 01 → 04 |
| 现在的实现细节（分层、闸门、生命周期） | 14 → 29 |
| 部署到某台机器 | 20 → 21 → 22 → 26 |
| 踩过的坑（**最有价值的部分**） | 24 → 25 → 26 → 28 → 29 |
| 怎么自己核实（不信任文档） | 30 §六 |

---

## 按时间读（演进过程）

### 设计与诊断

| 文档 | 内容 |
|---|---|
| [00-source-dsh-learning-v0.1.md](./00-source-dsh-learning-v0.1.md) | 最初的方案 |
| [01-interface-map.md](./01-interface-map.md) | 接口盘点 |
| [02-reuse-audit.md](./02-reuse-audit.md) | 哪些能复用 |
| [03-compatibility-report.md](./03-compatibility-report.md) | 兼容性 |
| [04-minimal-design.md](./04-minimal-design.md) | 最小设计 |
| [05-memory-chain-diagnosis.md](./05-memory-chain-diagnosis.md) | **记忆链诊断** —— 问题的真正形状 |
| [06-evidence.md](./06-evidence.md) | 证据 |
| [07-phase1-build.md](./07-phase1-build.md) | 第一阶段实现 |
| [08-next-phase-plan.md](./08-next-phase-plan.md) | 下一阶段计划 |

### 认知结构层

| 文档 | 内容 |
|---|---|
| [12-cognition-structure-layer.md](./12-cognition-structure-layer.md) | **认知结构层** —— 记忆按方法论组织（研究假设） |
| [14-a1-memory-engineering.md](./14-a1-memory-engineering.md) | A1 记忆工程（召回、注入、工作集退出） |

### 交接与评审

| 文档 | 内容 |
|---|---|
| [13-handoff-2026-12-08.md](./13-handoff-2026-12-08.md) | 交接 |
| [15-pilot-and-eval.md](./15-pilot-and-eval.md) | pilot 与评测 |
| [16-handoff-2026-12-09.md](./16-handoff-2026-12-09.md) | 交接 |
| [17-cognition-note.md](./17-cognition-note.md) | 认知线索 |
| [18-review-2026-12-10.md](./18-review-2026-12-10.md) | 评审 1 |
| [19-review-round2-2026-12-10.md](./19-review-round2-2026-12-10.md) | 评审 2 |

### 部署（2026-12-10）

| 文档 | 内容 |
|---|---|
| [20-system-a-onboarding.md](./20-system-a-onboarding.md) | 体系 A 接入 |
| [21-mangzhong-onboarding.md](./21-mangzhong-onboarding.md) | 芒种接入 |
| [22-promote-all-profiles.md](./22-promote-all-profiles.md) | 推广到所有 profile |
| [23-mangzhong-live-verified.md](./23-mangzhong-live-verified.md) | 芒种真实回合验证 |
| [24-all-sessions-coverage.md](./24-all-sessions-coverage.md) | **"所有会话都上 A"的核实与修复** |
| [25-backfill-all-sessions.md](./25-backfill-all-sessions.md) | 一次性采集 |
| [26-chushu-switch-plan.md](./26-chushu-switch-plan.md) | **处暑切换方案 + 14 条注意事项** |
| [27-progress-2026-12-10.md](./27-progress-2026-12-10.md) | 进度记录 |
| [28-review-round5-2026-12-10.md](./28-review-round5-2026-12-10.md) | 评审 5（含跨机器的 `disabled` 坑）|
| [29-lifecycle-cooling-vs-invalid.md](./29-lifecycle-cooling-vs-invalid.md) | **认知生命周期：冷却 ≠ 失效** |
| [30-phase1-closeout.md](./30-phase1-closeout.md) | **第一阶段结案** |

### 其他

- [DX-2026-12-07-learning-cron-diagnosis.md](./DX-2026-12-07-learning-cron-diagnosis.md) — cron 诊断

---

## 代码地图

```
cli/            —— 面向人的入口
  collect.mjs            采集（roundRobinByDir —— 不饿死任何入口）
  backfill.mjs           回填（历史材料）
  backfill-sessions.mjs  一次性采完历史会话
  import-evolve.mjs      evolve → 体系 A 的迁移（保真：scope/kind/confidence）
  reimport-evolve.mjs    迁移的**存量**修正
  recall.mjs             召回 CLI
  reflect.mjs            反思 CLI
  research.mjs           研究 CLI
  curate.mjs             闸门与容量 CLI
  consolidate.mjs        合并 CLI
  nightly.mjs            夜间：采集 → 影子召回 → 研究 → 反思 → 容量
  memory.mjs             memory_search / memory_get
  note.mjs               认知线索
  observe.mjs            使用观察
  topics.mjs             主题单元（跨项目材料）
  project.mjs            项目别名
  digest.mjs             会话摘要
  report.mjs             状态报告

learner/        —— 认知形成与治理
  parse.mjs              解析与 kind 契约
  prompts.mjs            各类提示词（研究/反思/重构）
  materials.mjs          实践经历的加载
  reflect.mjs            反思（五种结果）
  reconstruct.mjs        认知重构
  research.mjs           研究循环（NEW_COGMENT / METHODOLOGY / **REFINE**）
  curate.mjs             闸门、去重、**容量治理**
  consolidate.mjs        近重复合并
  lifecycle.mjs          **生命周期判定**（cooling ≠ invalid）
  observe.mjs            使用观察（有效贡献的反馈）
  observe-session.mjs    单会话观察
  sessionize.mjs         会话 → episode
  topics.mjs             主题单元
  tension.mjs            张力（矛盾认知）
  refs.mjs               证据引用解析
  llm.mjs                模型调用与降级

recall/         —— 召回
  recall.mjs             分层召回主流程
  tiers.mjs              hot / warm / cold / archive
  graph.mjs              认知图扩展
  progressive.mjs        渐进式召回

store/
  db.mjs                 存储 + 闸门 + 访问控制
  opportunity.mjs        反思机会事件

scripts/        —— 运维与自查
  check-system-a.js          接入状态自查
  check-evolve-stopped.mjs   跨机器核查 evolve 是否真的停了
  switch-chushu-to-system-a.mjs  处暑切换（备份 → 改配置 → 导入 → 校验）
  eval-recall.mjs            召回评测
  recall-ab.mjs              召回 A/B
  verify-a1.mjs              A1 验证
  verify-note-e2e.mjs        认知线索端到端
  reaudit-active.mjs         重新审核 active
  migrate-cognition-structure.mjs  认知结构层迁移
  backfill-failure-details.mjs     回填失败明细
```

---

## 三台机器

| 机器 | profile | 体系 A | evolve |
|---|---|---|---|
| 小白马 MINGT | ci / feishu / headless | ✓ | 停（pilot-evolve 是对照组）|
| 芒种 DESKTOP-N0HHQN3 | feishu / headless / web / grok-test | ✓ | 停 |
| 处暑 RainYun | feishu | ✓ | 停（从 bundles 移除）|

---

## 三个最容易踩的坑（复盘）

1. **`disabled: true` 对带 `config:` 的 override 无效** ——
   DSH 的判定是 `if (row.config === void 0 && ... disabled) continue`。
   ⇒ 禁插件要**从 bundles 移除**，不能只加 `disabled`。
2. **检测"有没有在注入"必须精确到消息事件 + `source.kind`** ——
   `grep 'plugin:xxx'` 会把**自己命令行里的字符串**算进去。
3. **`execFileSync` 的 `env` 必须嵌套** ——
   `{...process.env, KEY: v}` 会被忽略（要 `{env: {...process.env, KEY: v}}`），
   于是子进程用**默认路径**⇒ 可能写到生产库。
