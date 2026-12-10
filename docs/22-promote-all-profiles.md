# 体系 A 推广到所有会话（2026-12-10 晚）

**用户要求**（2026-12-10 晚）：
> 芒种这边就应该不仅是群，而是所有会话都上体系A了

**含义**：不只是飞书群那个入口（`feishu` profile），**headless / web / grok-test**
这些入口跑出来的会话也该有体系 A 的记忆。

---

## 一、推广前：芒种只有 feishu 有

```
feishu      a1-recall=True   evolve=1
headless    a1-recall=False  evolve=0
web         a1-recall=False  evolve=0
grok-test   a1-recall=False  evolve=0
```

## 二、推广后

| profile | 用途 | a1-recall | evolve | 解析验证 |
|---|---|---|---|---|
| `feishu` | 飞书桥 | ✅ | 禁用 | rc=0 |
| `headless` | one-shot 任务 | ✅ | 本来就没有 | rc=0 |
| `web` | 浏览器 UI | ✅ | 本来就没有 | rc=0 |
| `grok-test` | 测试 | ✅ | 本来就没有 | rc=0 |

**实测**（headless，真实回合）：
```
[a1-recall] recall(新) rows=3 chars=768 tiers={"cold":3} plan=none
[a1-recall] inject rows=3 chars=768 source=recall
```

## 三、小白马同样推广

| profile | a1-recall | evolve | 说明 |
|---|---|---|---|
| `ci` | ✅（已有） | 禁用 | CI 桥 |
| `feishu` | ✅ **新增** | **禁用** | 生产桥配置（当时没在跑，下次启动生效） |
| `headless` | ✅ **新增** | 本来就没有 | |
| `pilot-a1` | 已有 | 禁用 | **不动**（受控实验臂） |
| `pilot-evolve` | 无 | 禁用 | **不动**（对照臂：只有 evolve） |
| `pilot-none` | 无 | 禁用 | **不动**（对照臂：什么都不挂） |

⚠️ **pilot 三个臂绝对不能动** —— 它们是受控实验的变量。
改了 A/B 对照就废了。

## 四、为什么 a1-recall 能跨 profile 工作

它只依赖两样东西：
- `ctx.on("agent/pre-step")` —— **核心 agent 钩子**，任何用 dsh-agent 的 profile 都触发
- `ctx.inject(["tools"])` —— 工具服务

**与是不是 feishu 无关**。所以 web（浏览器 UI）也能用。

## 五、推广脚本踩到的三个坑

### ① `out.extend(entry)` 把字符串拆成了字符

`A1_ENTRIES` 是 list of strings，`for entry in A1_ENTRIES: out.extend(entry)`
⇒ `extend` 把字符串**按字符**迭代 ⇒ YAML 里出现一行几百个字符
⇒ 解析失败。

**症状**：grok-test 报 "bad indentation"，但生成的 patch「行数」看起来正常（390 行）。
**修法**：`out.append(entry)`。

### ② 空 patch `[]` 不能和 `- insert:` 并列

grok-test 的 patch 原本是 `[]`（空数组）。我按"在第一个 `- insert:` 之后插入"处理，
但它**没有** `- insert:` ⇒ 条目被追加到了 `[]` 后面 ⇒ 一个 YAML 文档不能
同时是空数组和数组项列表。

**修法**：空数组时**替换**成 `- insert:` 列表，不是追加。

### ③ 中文注释在这条链路上会被破坏

从 Linux 传到 Windows 的中文注释变成了 `?`（每个汉字一个问号）。
不影响 YAML 解析（`#` 后面是 `?` 仍是合法注释），但可读性毁了。

**修法**：推广脚本里的注释用**英文**。

## 六、验证方式

每个 profile 都要过 `dsh --profile X --dump-config`（rc=0）。
**这一步不能省** —— profile 解析失败 ⇒ **DSH 直接起不来**
（`loadProfileDirectory` 对 profile 自己的 patch 不降级，只有 bundle 循环降级）。

## 七、还没做的

1. **web profile 的运行时验证** —— 它是浏览器 UI 服务（不是 headless），
   插件加载成功、工具注册成功，但没有跑真实的 web 会话。
2. **芒种的白名单 open_id** 仍未设置（怕照抄别机的 id 静默丢消息）。
3. **处暑（RainYun）** 未动（用户说最后处理）。
