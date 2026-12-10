# 处暑切换：建议与依据（2026-12-10 晚）

**用户问**：
> 第三，处暑应该也像芒种一样 A 是整个 dsh 的生产体系，对应所有会话，
> 但是是不是你自己在会话内完成，还是我让外部 agent 来完成，你给我个意见

**我的意见：由外部 agent 完成，不要我在会话内做。** 理由在第三节，依据全是实测。

---

## 一、处暑现在是什么状态

| 项 | 实测值 |
|---|---|
| 桥进程 | pid 1884658（`dsh --profile feishu --verbose`，跑了 12 天） |
| profile bundles | `dsh-base` + `dsh-evolve` |
| evolve 存储 | `~/.dsh/storages/evolve_memory.json`（1.09MB，**今天 08:25 还在写**） |
| evolve 记忆条数 | **505**（fact 130 / decision 217 / lesson 96 / todo 33 / note 17 / preference 12） |
| 其中真正被用过 | **422 条**（accessCount 或 injectionCount > 0） |
| 作用域 | project 428 / user 77 |
| 活跃度 | **每周约 236 个会话**（stock-selector-v2 188 / dsh-ws 35 / 其他 13） |
| 会话来源 | 5 个目录（`--root--` / `--root-dsh-ws--` / `--root-project-workspace-stock-selector-v2--` 等） |

---

## 二、迁移**技术上可行**（已实测）

### 2.1 字段高度兼容

evolve 记录：`id / content / kind / tags / scope / project / importance /
createdAt / updatedAt / accessedAt / accessCount / injectionCount / ...`

体系 A cognition：`id / kind / scope / machine_id / project / content /
evidence_refs / counterexamples / related / status / confidence / origin /
created_at / updated_at / last_recalled_at / recall_count / retired_reason /
shadow_selected_count / injected_count / used_count / effective_count / ...`

**一一对应**：accessCount→used_count、injectionCount→injected_count、
scope=user→user、scope=project→machine（跨机器可见性更好）。

### 2.2 导入实测通过（**在副本上**）

```
node cli/import-evolve.mjs --evolve ~/.dsh/storages/evolve_memory.json
→ total: 505, imported: 505, skipped: 0, failed: 0
→ 召回正常（"飞书 桥 注入" 命中 2 条真实历史）
```

### 2.3 三个实测踩到的坑（已在工具里处理）

1. **`insertCognition` 要的是 JSON 字符串**，不是数组
   （`evidence_refs` 传数组会报 "Provided value cannot be bound to SQLite parameter 7"）。
2. **evolve 的 kind 不在体系 A 的集合里**（fact/decision/todo/preference/note
   vs env_fact/lesson/methodology/insight/framework/procedure）⇒ 需要映射。
3. **evolve 的 project 级记忆**在体系 A 里要落成 machine 级
   （否则别的机器看不见）。

---

## 三、为什么**不建议我在会话内做**

### 3.1 我就在处暑桥里面

实测：我的 shell 父进程就是 pid 1884658。

⇒ 切换需要**重启这个桥**（改 profile patch 后必须重启才生效）。
⇒ **重启会杀掉我自己** —— 这个会话当场断掉，而且是在生产桥上。

### 3.2 更要紧的：切换有真实风险

- **双份记忆窗口**：导入的 505 条 candidate 与 evolve 并存期间，
  Agent 会**同时**看到两套记忆（evolve 的注入 + 体系 A 的注入）。
  这正是设计要避免的（"两边都注入 = 双份上下文"）。
- **回滚路径**：evolve 的存储文件必须**留着**（它是回滚的唯一依据）。
- **生产桥是唯一入口**：每周 236 个会话在上面跑。

⇒ 这类"要重启宿主、且有双份风险窗口"的操作，**应该由一个不在宿主里的
执行者来做**，失败时那个执行者还能报告。

### 3.3 但准备工作我**已经做完**了

| 已完成 | 位置 |
|---|---|
| 导入工具（实测可用） | `cli/import-evolve.mjs` |
| profile patch 生成器（两台机器同款） | `dsh-feishu/pilot/promote-system-a-mingt.py` |
| 采集公平调度修复 | `collector/collect.mjs`（`roundRobinByDir`） |
| 一次性回填 CLI | `cli/backfill-sessions.mjs` |

---

## 四、给外部 agent 的步骤（已就绪）

```
# 0. 先在副本上演练（不碰生产）
cp ~/.dsh-learning/learning.db /tmp/rehearsal.db
DSH_LEARNING_DB=/tmp/rehearsal.db node cli/import-evolve.mjs --evolve ~/.dsh/storages/evolve_memory.json
DSH_LEARNING_DB=/tmp/rehearsal.db node cli/memory.mjs search "飞书 桥" --json

# 1. 备份（**evolve 存储必须留着** —— 它是回滚的唯一依据）
cp ~/.dsh/storages/evolve_memory.json ~/.dsh/storages/evolve_memory.json.bak-pre-systema
cp ~/.dsh/profiles/feishu/cordis.patch.yml ~/.dsh/profiles/feishu/cordis.patch.yml.bak-pre-systema

# 2. 生成并应用 profile patch（**禁用 evolve + 挂 a1-recall**）
node <dsh-feishu>/pilot/promote-system-a-mingt.py --out /tmp/system-a.yml   # 或直接编辑 patch
#   ⇒ evolve 那项加 disabled: true；加 - insert: a1-recall 块

# 3. **先导入，再重启**（顺序重要：导入完成前不能禁 evolve，否则记忆断档）
DSH_LEARNING_DB=~/.dsh-learning/learning.db node cli/import-evolve.mjs --evolve ~/.dsh/storages/evolve_memory.json

# 4. 验证 DSH 能解析新 patch（**这一步不做就别重启**）
dsh --profile feishu --dump-config   # 退出码必须 0

# 5. 重启桥（在宿主之外做）
/root/.dsh/feishu/restart-now.sh     # 或 systemd / 计划任务

# 6. 验收
#   - 桥日志里有 "[a1-recall] inject rows=N"
#   - evolve 不再注入（无 "evolve" 相关注入日志）
#   - 召回正常：node cli/memory.mjs search "<关键词>" --json
```

---

## 五、还没定的两件事

1. **导入的 505 条要不要全部进？** 里面有 33 条 todo、217 条 decision——
   todo 类的时效性可能已经过了。建议导入后让**常规研究循环**自然淘汰
   （它们会作为 candidate 参与证据闸门），而不是人工挑。

2. **切换的时机**：处暑每周 236 个会话。切换的那天最好**没有正在进行的
   会话**（用户在桥里发消息 ⇒ 会被打断）。
