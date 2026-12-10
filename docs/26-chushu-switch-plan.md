# 处暑（RainYun）切换到体系 A —— 完整方案

**日期**：2026-12-10
**执行者**：**外部 agent**（不是会话内的开发 agent）
**目标**：把处暑的 dsh 生产记忆体系从 `dsh-evolve` 换成体系 A（A1 分层召回 + 主动召回 + 认知线索 + 反思机会），**且不丢失已有的 505 条 evolve 记忆**。

---

## 零、为什么由外部 agent 执行（不是会话内）

| # | 理由 | 事实 |
|---|---|---|
| 1 | **会话内的开发 agent 就在处暑桥里** | 开发 agent 的 shell 父进程 = `pid 1884658`（`dsh --profile feishu`）。切换必须停桥改配置再重启 ⇒ 从里面做等于自杀 |
| 2 | **切换是不可逆的一步** | 记忆系统一换，配置错了处暑当场失忆。必须在**看得见的会话外**做，出问题能立刻回滚 |
| 3 | **需要外部视角验收** | 会话内的 agent 做这件事，判断会带着"我要把它做成"的倾向；这一步最需要的恰恰是"确认它做对了没有"的外部检查 |

**执行者须知**：你不在处暑桥的会话里，你有独立的 shell 和独立的判断。这是优势，不是障碍。

---

## 一、切换前的事实基线（全部实测，别重新猜）

| 项 | 值 | 怎么查的 |
|---|---|---|
| 处暑桥 pid | `1884658`（`dsh --profile feishu --verbose`） | `ps aux \| grep "profile feishu"` |
| profile 路径 | `/root/.dsh/profiles/feishu/` | — |
| bundle | `dsh-base` + `dsh-evolve` | `cat profiles/feishu/package.json` |
| evolve 存储 | `/root/.dsh/storages/evolve_memory.json`（**1.09MB，今天 08:25 还在写**） | `ls -la` |
| evolve 记忆条数 | **505**（fact 130 / decision 217 / lesson 96 / todo 33 / preference 12 / note 17） | 见 `§五` 的校验命令 |
| 其中真正被用过 | **422 条**（`accessCount`/`injectionCount` > 0） | 同上 |
| 作用域分布 | project 428 / user 77 | 同上 |
| 体系 A 的库 | `/root/.dsh-learning/learning.db`（**59MB**，已有 106 条认知） | `ls -la` |
| 机器标识 | `RainYun-c438TDGn@a12679365b7f` | `node -e "import('./collector/collect.mjs').then(m=>console.log(m.machineId()))"` |
| 会话活跃度 | 每周约 236 个会话（stock-selector-v2 188 / dsh-ws 35 / 其他 13） | 库里的 episode 统计 |
| 已有插件 | `feishu-bridge` / `injection-dedupe`（+ evolve 的 storage 三件套） | `grep "id: " cordis.patch.yml` |

### 已验证的可行性

- ✅ 迁移**实测通过**：505 条导入成功、0 失败、召回正常（生产库**副本**上验证的）
- ✅ 使用历史**能继承**：`used_count`/`effective_count`/`recall_count`/`injected_count`
  正好对应 evolve 的 `accessCount`/`injectionCount` ⇒ 分层不冷启动
- ✅ 路径全部就位：`/root/dsh-ws/dsh-learning`（记忆库 + CLI）、`/root/dsh-ws/dsh-feishu/plugins/`（插件）

---

## 二、⚠️ 注意事项（**每一条都有代价，请逐条读完**）

### 2.1 双份记忆是最危险的中间态

**evolve 与体系 A 都开着 ⇒ 模型同时看到两份记忆。**

evolve 注入 505 条（约 137K 字符），体系 A 再注入一批 ⇒ 上下文翻倍、
且两条可能矛盾。**绝不能"先导入再慢慢禁用"，也不能"先禁用再导入"**。

⇒ **顺序必须是：停桥 → 改配置（禁用 evolve + 挂 a1-recall）→ 导入 → 起桥**，
中间**没有桥在跑**的窗口。

### 2.2 `injection-dedupe` 插件会变成空转

它是**专门为 evolve 写的**（只处理 `source.kind === 'plugin:dsh-evolve'` 的节点）。
切到体系 A 后它什么都不做 —— **不冲突，但也没用了**。

- 可以留着（无害）
- 也可以删（更干净）
- **不要**改成处理体系 A 的注入 —— 体系 A 有自己的 `a1-workset` 退出机制，
  两套都开会重复

### 2.3 导入的 507 条是 **active**（实测，不是 candidate）

⚠️ 我原先在这份方案里写的是"全部是 candidate"——**那是错的**，
写的时候没实测。实测结果：

- `import-evolve.mjs` 把它们导成 **`active`**（507 条全是 active）。
  这**忠于 evolve 的语义**（evolve 的记录没有 status 字段，"存在=在生效"），
  也和 `§2.4` 的"分层冷启动"是**两件不同的事**（分层看的是使用次数，不是状态）。
- evolve 现在的记录数是 **507**（不是 505 —— 切换期间 evolve 又长了 2 条）。

⇒ **切换后体系 A 立刻能用上这 507 条**，不会因为状态而丢记忆。
   实测注入里能看到它们（`source.summary` 里是 `mig_*` id）。

### 2.4 分层冷启动：全在 cold 层

体系 A 的 hot/warm 门槛由**真实使用**跨过（影子计数永远达不到门槛，
否则检索机制会自我强化）。

evolve 的 `accessCount` 会映射到 `used_count` ⇒ **继承下来的记忆不是全 cold**。
但**新学的**认知要靠实际被用过才升层。

⇒ 头两周注入量偏低是**预期行为**，不是故障。

### 2.5 505 条里有 33 条 todo —— 时效性可能已过

`todo` 类的内容可能已经不适用了。

**不要人工挑**。导入后让常规研究循环自然淘汰（它们作为 candidate 参与
证据闸门）。人工挑反而容易删掉还没过期的好东西。

### 2.6 `import-evolve.mjs` 的字段契约（踩过的坑）

`insertCognition` 的 `evidence_refs`/`counterexamples`/`related` 收的是
**已 JSON 序列化的字符串**，不是数组。传数组会报
`Provided value cannot be bound to SQLite parameter 7`。

⇒ 脚本已经处理，**但如果你要自己写导入逻辑，注意这一点**。

### 2.7 回滚要**两个**东西都还原

只还原 profile 不够 —— 导入的 505 条还在库里。

⇒ 回滚 = 还原 profile **+** 从备份恢复 `learning.db`
   （脚本 `--rollback` 会做，但**第一次切换前务必确认备份存在**）。

### 2.8 切换时机

处暑每周 236 个会话。**切换那一刻最好没有正在进行的会话**
（用户在桥里发消息 ⇒ 会被打断）。

⇒ 建议在**你不用桥的时候**做。

### 2.9 处暑的 `~/.dsh/storages/` 是 **evolve 专属**的

`storage-json` / `storage-domain` / `storage` 三件套是 evolve 的依赖
（注释里写了"dsh-evolve 依赖 storageDomain 服务"）。

⇒ **禁用 evolve 后这三件套是否还需要，取决于有没有别的插件用它们。**
   留着最安全（不产生注入，只是多几个服务）。
   **不要先删** —— 删了才发现有依赖就来不及了。


### 2.10 ⚠️⚠️ **禁用 evolve 的正确做法：从 bundles 里移除**（实测踩到）

> **2026-12-10 补充**：这个坑**不只处暑有** —— 小白马的 `feishu` profile
> 和芒种的 `feishu` profile 都是同样的问题（带 config 的 override +
> `disabled: true` ⇒ 无效）。三台机器已全部核查并修好。
> **判据**：带 config 的 override，`disabled` 无效；无 config 的 override 才生效。

**`disabled: true` 对带 `config:` 的 override 无效。**

DSH 的判定（`dsh-app-boot/lib/index.js`）：
```js
if (row.config === void 0 && row.group !== true && (row.disabled === true || ...)) continue;
```
⇒ **`config` 存在时，`disabled` 被忽略**。

实测：处暑的 evolve override 带着 `config:`（memoryMaxChars 等），
加 `disabled: true` 后 **evolve 照常加载、照常注入**（切换后 40 分钟里注了 31 次）。

**正确做法**：把 `dsh-evolve` 从 profile 的 bundle 列表里去掉：

```jsonc
// ~/.dsh/profiles/feishu/package.json
"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base"] } }   // ← 去掉 "dsh-evolve"
```

然后**删掉**那个 `- id: evolve` override —— 否则会报
`patch: entry "evolve" not found`。

验证：`dsh --profile feishu --dump-config | grep -c dsh-evolve` ⇒ **0**。

> **回滚**：把 `dsh-evolve` 加回 bundles 即可（数据文件一直保留）。

### 2.11 ⚠️ 验证"evolve 被禁用"不要看配置树

`--dump-config` **会显示被禁用的项**（它显示的是配置树，不是加载结果）。
⇒ 看到 `- id: evolve` 还在，**不代表它没被禁用**。

正确的验证有两种：
1. 配置树里确认 `disabled: true` **在 evolve 那项上**（不在 config 块里）；
2. **起桥后看日志** —— evolve 被禁用时，桥启动日志里**不会有**它的加载记录
   （芒种/小白马实测：禁用后日志里只剩 a1-recall / memory-tools 等）。

### 2.12 ⚠️ 导入工具必须幂等（实测踩到）

`import-evolve.mjs` 第二次跑时，505 条全部报 `UNIQUE constraint failed: cognition.id`，
脚本会**中止在切换流程的中途**。

⇒ 已修：导入前先查 `mig_<id>` 是否已存在，存在就**跳过**（计入 skipped）。
现在重复跑是 `imported: 0, skipped: 505, failed: 0`。

⚠️ 切换过程中如果中断，**重跑 import 是安全的**。

### 步骤 -1（可选但推荐）：用脚本干跑一遍

脚本已经把「备份 → 改 patch → 导入 → 验证」串成了一步一步的可逆操作：

```bash
cd /root/dsh-ws/dsh-learning

# ① 干跑：只看要做什么，不改任何东西
node scripts/switch-chushu-to-system-a.mjs --plan

# ② 备份（可跳过 —— 脚本的 --apply 会自动先备份）
node scripts/switch-chushu-to-system-a.mjs --backup-only

# ③ 执行（停桥后跑）：备份 → 改 patch → 导入 → 验证
node scripts/switch-chushu-to-system-a.mjs --apply

# ④ 回滚（出问题时）
node scripts/switch-chushu-to-system-a.mjs --rollback
```

**脚本做什么、不做什么**：

| | 做 | 不做 |
|---|---|---|
| 备份 | patch / evolve_memory.json / learning.db 三份 | — |
| 改 patch | 给 evolve 加 `disabled: true`；**追加**一个独立 `- insert:` 块挂三个插件 | 不删 storage 三件套、不删 injection-dedupe |
| 导入 | 调 `cli/import-evolve.mjs`（幂等） | 不改任何已有认知 |
| 验证 | 检查库 + 配置 | **不停桥、不起桥**（那是人的操作） |

⚠️ **脚本不会碰桥** —— 桥是处暑的生产宿主，停它必须由人做（飞书 `/restart`）。

---

## 三、执行步骤（**照做，别改顺序**）

### 步骤 0：确认前置条件

```bash
# ① 处暑桥在跑（生产状态）
ps aux | grep "profile feishu" | grep -v grep

# ② evolve 数据完好
ls -la /root/.dsh/storages/evolve_memory.json

# ③ 体系 A 的代码在位
ls /root/dsh-ws/dsh-learning/cli/{recall,note,reflect,memory}.mjs
ls /root/dsh-ws/dsh-feishu/plugins/{a1-recall,cognition-note,reflection-opportunity}.js

# ④ 没有正在进行的会话（你自己判断）
```

### 步骤 1：**备份**（不可跳过）

```bash
# 用脚本做，它会做完整性校验
node /root/dsh-ws/dsh-learning/scripts/switch-chushu-to-system-a.js --backup-only
```

产出（`/root/.dsh-learning/backup/chushu-switch-<时间戳>/`）：
- `evolve_memory.json`（原样）
- `learning.db`（完整快照）
- `cordis.patch.yml`（原样）
- `manifest.json`（记录各项 md5 与条数）

**验收**：脚本会打印每项的大小与 md5。**记下来**。

### 步骤 2：**干跑**（不改动任何东西）

```bash
node /root/dsh-ws/dsh-learning/scripts/switch-chushu-to-system-a.js --dry-run
```

它会打印：
- 即将备份什么
- 即将改 profile 的哪几行（改前/改后对照）
- 即将导入多少条记忆
- **不执行任何写操作**

**逐行读它的输出**。有意外就停。

### 步骤 3：**执行切换**（停桥 → 改 → 导入 → 起桥）

```bash
node /root/dsh-ws/dsh-learning/scripts/switch-chushu-to-system-a.js --apply
```

脚本按这个顺序做（**顺序是设计的一部分，不要拆开手动做**）：

1. 备份（步骤 1 的内容，再做一次，确保最新）
2. **停桥**（`kill 1884658`）
3. 改 `profiles/feishu/cordis.patch.yml`：
   - evolve 那项加 `disabled: true`（**改已有项，不新增** —— 同 id 两项会让 DSH 行为含糊）
   - 挂 `a1-recall`（含 `worksetExit: true`）
   - 独立挂 `cognition-note`、`reflection-opportunity`
4. **验证 patch 能被 DSH 解析**（`--profile feishu --dump-config` 必须 rc=0）
   —— **解析失败就回滚并退出**（profile 坏 ⇒ 桥起不来）
5. 导入 evolve 记忆（505 条）
6. **起桥**
7. 打印验收清单

### 步骤 4：**验收**（这一步不能省）

```bash
# ① 桥活着
ps aux | grep "profile feishu" | grep -v grep

# ② evolve 真的没注入了（不该再有 plugin:dsh-evolve 的注入）
grep -c "plugin:dsh-evolve" /root/.dsh/sessions/*/*/session.v4.jsonl.zstd 2>/dev/null | head -3

# ③ 体系 A 真的在注入（新会话里应有 a1 notice）
grep -c "plugin:dsh-feishu-a1" /root/.dsh/sessions/*/*/session.v4.jsonl.zstd 2>/dev/null | tail -3

# ④ 记忆库里 505 条 imported 认知都在
node /root/dsh-ws/dsh-learning/cli/memory.mjs search "飞书 桥 注入" --json | head -20

# ⑤ 召回能命中刚导入的
node /root/dsh-ws/dsh-learning/cli/recall.mjs "飞书 桥 消息 注入" --json | head -20
```

**然后：你在飞书里发一条消息给处暑**，看它是否：
- 引用了注入的记忆（说明召回在工作）
- 没有重复看到同一批记忆（说明没有双份）

### 步骤 5：观察一周

**看什么**（不要看数量，看行为）：
- 注入量是否稳定（不是 0，也不是几百条）
- 有没有"同一段记忆出现多遍"（双份的征兆）
- 主动召回有没有被用到（`memory_search` 调用记录）
- `~/.dsh-learning/learning.log` 里的 nightly 有没有正常跑

---

## 四、回滚

### 什么时候回滚

- 桥起不来（profile 解析失败）
- 注入量异常（0 或爆炸）
- 模型行为明显退化（比 evolve 差很多）

### 怎么回滚

```bash
node /root/dsh-ws/dsh-learning/scripts/switch-chushu-to-system-a.js --rollback
```

脚本会：
1. 从备份还原 `cordis.patch.yml`（evolve 恢复启用，a1-recall 移除）
2. 从备份还原 `learning.db`（**移除导入的 505 条**）
3. 起桥
4. 打印验证结果

**回滚是完整的**：记忆回到 evolve 的 505 条 + 体系 A 自己的 106 条。

---

## 五、校验命令（外部 agent 用来独立核对，不信任脚本的自述）

```bash
# evolve 里有多少条、各是什么 kind
node -e "
const d=require('/root/.dsh/storages/evolve_memory.json');
const recs=Object.values(d.tables?.records??{});
const k={}; for(const r of recs) k[r.kind]=(k[r.kind]||0)+1;
console.log('总条数', recs.length, k);
console.log('被用过的', recs.filter(r=>r.accessCount>0||r.injectionCount>0).length);
"

# 体系 A 库里的认知（切换后应该是 106 + 505 = 611 左右）
node --input-type=module -e "
import { openStore } from '/root/dsh-ws/dsh-learning/store/db.mjs';
const db = openStore('/root/.dsh-learning/learning.db', { readonly: true });
console.log('cognition', db.prepare('SELECT COUNT(*) n FROM cognition').get().n);
console.log(db.prepare('SELECT status, COUNT(*) n FROM cognition GROUP BY status').all());
db.close();
"

# profile 能不能解析（**必须 rc=0**）
/opt/dsh-021/node_modules/.bin/dsh --profile feishu --dump-config >/dev/null 2>&1; echo "rc=$?"
```

---

## 六、已知不做的事

1. **不删 `injection-dedupe`**（§2.2）—— 留着无害，删了要额外验证
2. **不人工清理 todo**（§2.5）—— 让闸门自然淘汰
3. **不动 storage 三件套**（§2.9）—— 禁用 evolve 不等于卸载它的依赖
4. **不删 evolve 数据**（§2.10）—— 回滚凭据
5. **不改 `usePlan` 默认值** —— 上一轮已定：默认不做模型层规划（`cli/recall.mjs` 默认不规划）

### 2.13 ⚠️ ⚠️ **别在测试时把导入打进生产库**（我犯过）

我写这个导入工具时，为了"验证它能用"，直接对着**生产库**
`/root/.dsh-learning/learning.db` 跑了一次 ⇒ **505 条混进了生产库**
（106 → 611）。

生产库是**正在被 nightly 写**的库。混进去 505 条 candidate 意味着：
- 那些 evolve 记忆会**被体系 A 当成自己的**参与闸门；
- 它们的 id 是 `mig_*`，与体系 A 自己的认知混在一起，事后很难分辨；
- 回滚时它们不会消失（回滚只改 patch，不删认知）。

**已清理**（611 → 106，导入前先备份了整库）。

**根因不只是"手滑"，是脚本的一个真 bug**（已修）：

```js
// ❌ 错的：execFileSync 的第三参是 { encoding, ...opts }，
//    env 必须是**嵌套**的一层。直接展开 ⇒ 子进程继承父进程的环境
//    ⇒ DSH_LEARNING_DB 没传下去 ⇒ import-evolve 用了**默认路径**
//    ⇒ 也就是生产库。
run(cmd, args, { ...process.env, DSH_LEARNING_DB: DB });

// ✅ 对的
run(cmd, args, { env: { ...process.env, DSH_LEARNING_DB: DB } });
```

⇒ **外部 agent 用这个脚本时，请先确认 `SWITCH_DB` 指对了**，
或者直接用 §三 的手工步骤（不用脚本）。

⇒ **正确做法**：验证导入一定用**副本库**：

```bash
cp /root/.dsh-learning/learning.db /tmp/t.db
DSH_LEARNING_DB=/tmp/t.db node cli/import-evolve.mjs --evolve <evolve.json>
```

脚本本身已经支持 `SWITCH_DB` 环境变量覆盖（就是为这个）。

### 2.14 别删 evolve 的数据文件

`evolve_memory.json` 是**回滚的唯一凭据**。切换后它**不再被写入**，
但**必须保留**。

---
