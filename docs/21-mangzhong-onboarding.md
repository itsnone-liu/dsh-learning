# 芒种接入：体系 A 已上线（2026-12-10 晚）

**用户决策**（2026-12-10）：
> 高频工作 agent 的接入用芒果机器的 dsh，配置和处暑基本一样，如果有不同按需要调整，
> 目前已无工作进程可以结束，在小白马机器上完成几个小问题处理后做芒果机器的完整体系 A 接入，
> 可以替换 evolve。

**接入对象**：芒种（`mangzhong@desktop-n0hhqn3` / `DESKTOP-N0HHQN3`，Windows，
Tailscale `100.84.28.40:2222`，用户 `pc`）。

---

## 一、芒种的实际环境（勘察结果）

| 项 | 值 |
|---|---|
| DSH | `D:\dsh-021\node_modules\@deepseek-ai\dsh`（**0.2.1-rc.3**，与处暑/MINGT 同版）|
| 桥 repo | `D:\qjcNetDiskDownload\dsh-feishu` |
| node | `D:\qjcNetDiskDownload\nodejs\node.exe`（v24.14.1）|
| DSH_HOME | `C:\Users\pc\.dsh` |
| 桥启动 | `Startup\dsh-feishu.bat` → `_gw_task.cmd` → `D:\dsh-install\run_bridge.ps1` |
| 桥重启 | 计划任务 `\dsh-feishu-restart`（**SelfGuard 推荐路径**）|
| evolve 存储 | `C:\Users\pc\.dsh\storages\evolve_memory.json`（1.5MB，**11-13 后没更新**）|
| 历史会话 | `sessions` 462 个（162MB）+ `sessions-archive` 557 个（439MB）|
| 主要工作 | AI-Teaching-Assistant（337/339 episode）+ g1 教材项目 |

**与处暑的差异只有路径**（`D:\...` vs `/root/...`），逻辑完全一致。

---

## 二、接入后的状态（实测）

```
episodes: 572        cognition: 16（10 active + 6 candidate）
kinds: 6 env_fact / 4 lesson / 3 methodology / 2 insight / 1 procedure
research: 35 repeated_failure + 32 unexplained_failure + 28 open_sample + 11 cross_project
reflect: abstraction:inserted
```

芒种**从自己的历史工作里学出了具体知识**，不是空话：

> 「用 project/103 的解压日志判断本地奇偶端口：1500-1580 是服务器时开双通道，
> 本地则默认走单通道。Python 脚本负责统计、抽帧、按章节切分。」

召回实测（`cli/recall.mjs` 在芒种上）：

```
tiers: {archive: 2}  picked: 2
  procedure  | 文件命名约定（pwsh/Python 统一走 CJK 环境，...
  methodology| 用 project/103 的解压日志判断本地奇偶端口...
```

---

## 三、部署过程与三个坑

### 3.1 坑一：SSH 用户名（我第一次全试错）

记忆里写着 `ssh -i pc_ed25519 -p 2222 pc@100.84.28.40`，
但我第一轮试的是 `root` 和 `Administrator` ⇒ 全部 Permission denied。

⇒ **先读记忆里的登录方式，别自己猜用户名。**

### 3.2 坑二：DSH 的 `ctx.inject(["tools"])` 回调会执行多次

**同一个插件被装了两遍** ⇒ 第二次 `tools.register` 抛
`tool "cognition_note" is already registered`。

症状极误导：日志看起来像"两个插件打架"，实际是**同一个插件装了两遍**。

修法：记在 **ctx 上**（不是模块级 —— 模块级会跨测试/跨 profile 污染），
重复调用直接跳过。三个插件都改了：
`memory-tools.js` / `cognition-note.js` / `reflection-opportunity.js`。

附带结论：**a1-recall 不该再注册 note/opportunity**（它们本来就独立挂载），
默认改成 `false`。

### 3.3 坑三：LLM key 的来源

芒种的 key 在**用户环境变量**里（`BAILIAN_TOKEN_PLAN_API_KEY`，token-plan 网关），
而 dsh-learning 默认读 `DSH_LEARNING_API_KEY` / `DASHSCOPE_API_KEY` ⇒ 401
⇒ 研究循环全挂（`error: 6`）。

修法：`config.mjs` 加载时读 `~/.dsh/learning.env`（**已存在的 process.env 优先**），
key 随机器走，不改代码。

---

## 四、回滚路径

| 项 | 状态 |
|---|---|
| evolve 数据 | **保留**（`C:\Users\pc\.dsh\storages\evolve_memory.json` 未动）|
| 原 profile patch | **保留**（`D:\dsh-install\backup\pre-systema-*\cordis.patch.yml`）|
| evolve 停用方式 | patch 里 `disabled: true` ⇒ **改回 false 即恢复** |
| 桥重启 | `schtasks /run /tn dsh-feishu-restart` |

---

## 五、还没做的

1. **注入在芒种真实回合里的实证**——召回 CLI 已验证，但桥还没收到真实消息
   （芒种的白名单 open_id 未知）。需要人在芒种群里发一条消息。
2. **处暑（RainYun）**——用户说"最后再处理"，未动（仍是 evolve）。
3. 芒种的 `learning.env` 需要在**交互会话**里也生效（ssh 会话读不到用户环境变量）。
