# Phase 0 · 证据清单（可复现）

每条结论对应的命令与实测输出。所有命令在 2026-12-03 本机执行，只读，未修改任何生产文件。

---

## E1 生产版本是 0.2.1-rc.3，不是 nvm 里的 rc.7

```bash
ps aux | grep dsh | grep -v grep
# → node /opt/dsh-021/node_modules/.bin/dsh --profile feishu --verbose   (PID 2242678)
# → node /opt/dsh-021/node_modules/.bin/dsh web ...                      (PID 1982550)

node -p "require('/opt/dsh-021/node_modules/@deepseek-ai/dsh/package.json').version"
# → 0.2.1-rc.3
node -p "require('/opt/dsh-021/node_modules/@deepseek-ai/cordis/package.json').version"   # 4.0.5
node -p "require('/opt/dsh-021/node_modules/@deepseek-ai/schemastery/package.json').version" # 3.18.5
~/.nvm/versions/node/v22.22.1/bin/dsh --version   # 0.1.0-rc.7（回滚杠杆）
```

## E2 会话日志完整含工具轨迹（无需 Collector Hook）

```bash
cd ~/.dsh/sessions && for f in $(find . -name '*.zstd' | head -40); do zstdcat "$f"; done \
 | python3 -c "import sys,json,collections; c=collections.Counter()
for l in sys.stdin:
  l=l.strip()
  if l:
    try: c[json.loads(l).get('type')]+=1
    except: pass
print(c.most_common(20))"
# → tool/call 6392 / tool/result 6390 / step/start 6196 / assistant/message 6174 / user/message 1603 ...
```

## E3 日志内容构成：87.6% 在工具侧

6 个 10–60 万字节的 session，1783 事件：

```bash
cd /root/dsh-ws/dsh-learning && python3 measure_composition.py --limit 6
# sessions = 6, events = 2349
# tool_result_text  609,407  56.2%
# tool_call_args    340,274  31.4%
# user_text         129,054  11.9%
# assistant_text      5,512   0.5%
# tool-side share = 87.6%
```

另一样本（`--limit 4`，1768 事件）得 59.5 / 29.1 / 11.0 / 0.4，工具侧 **88.6%**。
结论稳健：**工具侧占 83–89%，assistant 散文占 0.4–0.7%**。

## E4 `node:sqlite` + FTS5 可用

```bash
node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(':memory:');
db.exec('CREATE VIRTUAL TABLE t USING fts5(x)'); db.exec(\"INSERT INTO t VALUES('hello 课件')\");
console.log(db.prepare('SELECT * FROM t WHERE t MATCH ?').all('hello'));"
# → [ { x: 'hello 课件' } ]   （伴随 ExperimentalWarning）
```

## E5 zstd 多帧陷阱（两个语言都中招）

```bash
F=~/.dsh/sessions-archive/2026-11-22/--root-project-workspace-stock-selector-v2--/session-7313eb45-2b44-4168-a010-06f62a863e5a/session.jsonl.zstd
zstdcat $F | wc -l                     # 9384 行
python3 -c "import zstandard;print(len(zstandard.ZstdDecompressor().decompress(open('$F','rb').read())))"
# → 216 字节（只有第一帧！）
node -e "const fs=require('fs'),z=require('node:zlib');console.log(z.zstdDecompressSync(fs.readFileSync('$F')).length)"
# → 216 字节（同样只解第一帧）
```

按 `28 B5 2F FD` 切帧后逐帧解：**236 帧 / 5,457,110 字节**（可行但脆弱，只作应急）。

## E6 记忆库容量双爆

```bash
python3 - <<'EOF'
import json
r=json.load(open('/root/.dsh/storages/evolve_memory.json'))['tables']['records']
rows=[v for v in r.values() if isinstance(v,dict) and 'content' in v]
print('records', len(rows), 'chars', sum(len(x['content']) for x in rows))
EOF
# → records 431 chars 289393（含已忘 68 条）
```

`memory_budget` 工具输出：

```json
{"enabled": true, "used": 192668, "max": 80000, "overBudget": true, "overBy": 112668}
```

`memory_stats`：`total 363 / confirmed 313 / pending 50 / maxRecords 400 / project 296 / user 67`

## E7 注入预算

`dsh-evolve/lib/spec.js`：

```js
injectCount: 3,          // 每步最多 3 条
injectMaxChars: 1200,    // 1200 字符
tier1MaxChars: 2200,     // 每轮常驻快照
tier1Scope: 'user', tier1Kinds: ['preference','fact'], tier1MinImportance: 2
reviewEveryTurns: 5, reviewMaxSnapshotChars: 12000, reviewMaxTokens: 1200
```

## E8 后台评审只看文本、只允许用户锚定

`dsh-evolve/lib/review.js` `REVIEW_SYSTEM` 原文关键行：

> "Extract a memory ONLY if it will still matter in a future session."
> "Do NOT record something the user did not actually say or endorse."

采集器只累加 `user/message` 与 `assistant/message` 的 text block（`lib/index.js` 的 `collector.add('user'|'assistant', ...)`），**无 tool 事件**。

## E9 项目域过滤补丁

`dsh-evolve/lib/index.js:191`：

```js
function projectKeyOfCarrier(carrier) {
  const cwd = carrier?.agent?.session?.header?.cwd ?? carrier?.session?.header?.cwd;
  return basename(cwd) || cwd;
}
```

`dsh-evolve/lib/store.js:591`：

```js
const projectVisible = (r) => allowAllProjects || projectKey === ''
  || r.scope !== 'project' || String(r.project ?? '') === ''
  || String(r.project ?? '') === projectKey;
```

## E10 官方 sessionQuery 存在但被关闭

```bash
cat ~/.dsh/profiles/feishu/cordis.patch.yml   # 无 sessionQuery 覆盖
/opt/dsh-021/node_modules/.bin/dsh --profile feishu --dump-config | sed -n '215,225p'
# - id: session-query-sqlite
#   name: '@deepseek-ai/dsh-session-query-sqlite'
#   config: { path: ':memory:', openAt: never }
```

接口清单：`/opt/dsh-021/node_modules/@deepseek-ai/dsh-session-query/README.md`（能力表）。

## E11 CJK 分词不可用

```bash
grep -n "tokenize" /opt/dsh-021/node_modules/@deepseek-ai/dsh-session-query-sqlite/lib/index.js
# 114:      tokenize = 'unicode61'
# 144:      tokenize = 'unicode61'
```

evolve 的对照解法：`dsh-evolve/lib/fts.js` `tokenizeBigram` + `encodeToken`（CJK bigram → `z<hex>`）。

## E12 本地 embedding 可用（零成本、无 GPU）

```bash
python3 -c "
import time
from fastembed import TextEmbedding
t=time.time(); m=TextEmbedding('BAAI/bge-small-zh-v1.5'); print('load',round(time.time()-t,2),'s')
t=time.time(); v=list(m.embed(['课件项目在非默认工作目录下'])); print('embed',round(time.time()-t,3),'s dim',len(v[0]))"
# → load 0.54 s / embed 0.013 s dim 512
```

## E13 开源项目许可证（逐一核实 LICENSE 原件）

```bash
for r in agentscope-ai/ReMe NousResearch/hermes-agent letta-ai/letta-code; do
  curl -s "https://api.github.com/repos/$r" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['full_name'],d['license']['spdx_id'],d['pushed_at'])"
done
# ReMe Apache-2.0 2026-12-03 / hermes-agent MIT 2026-12-03 / letta-code Apache-2.0 2026-12-03

curl -s https://raw.githubusercontent.com/LeapLabTHU/ExpeL/main/LICENSE | head -2        # Apache 2.0
curl -s https://raw.githubusercontent.com/hindsightai/hindsight/main/LICENSE | head -2   # MIT
curl -s https://raw.githubusercontent.com/WujiangXu/A-mem/main/LICENSE | head -2         # MIT
curl -s https://raw.githubusercontent.com/zorazrw/agent-workflow-memory/main/LICENSE | head -2  # Apache 2.0
curl -s https://raw.githubusercontent.com/ace-agent/ace/main/LICENSE.txt | head -2       # Apache 2.0（注意是 .txt）
```

注：`vectorize-io/hindsight` 已 301 → `hindsightai/hindsight`；`ace-agent/ace` 的许可证文件名为 `LICENSE.txt`（`LICENSE`/`LICENSE.md` 均 404）。

## E14 ReMe 插件的 peer 区间与本地缺口

```bash
curl -s https://registry.npmjs.org/@agentscope-ai/reme-dsh-plugin \
 | python3 -c "import sys,json;d=json.load(sys.stdin);v=d['versions'][d['dist-tags']['latest']];print(d['dist-tags']['latest']);print(json.dumps(v['peerDependencies'],indent=1))"
# latest 0.1.3
# dsh-* : ^0.1.7-rc.2 || ^0.2.0-rc.2 || ^0.2.1-alpha.2 || ^0.2.2-alpha.2
# cordis: ~4.0.4 || ^4.0.5-alpha.1 || ~4.0.6-alpha.1
# engines.node: ^22.19.0 || >=24.0.0
```

```bash
ls /opt/dsh-021/node_modules/@deepseek-ai | grep client-ui-primitives   # 无输出 = 缺包
```

## E15 调度现状（cron / systemd / headless 形态）

```bash
crontab -l | grep -E "dsh-archive|ei5_cron"      # 已有 flock 防重入惯例
systemctl cat fabric-dream.service               # oneshot + timer 先例
/opt/dsh-021/node_modules/.bin/dsh --help | grep headless
# dsh --profile headless "run the tests"   → 一次性会话
```

## E16 后台作业（背景扫描）使用记录

- `/tmp/scan103.txt`：全量日志扫描 `103` 引用（135 行）。**结论：本机不存在方案所指的 103 目录案例**；命中的 `/root/project/workspace/project-103` 是另一个项目（AI 教学视频生产系统），与方案案例无关，用户已确认 103 仅为示例。故未将其写入任何结论。

---

## 未能核验 / 明确标注为未知的项

1. ExpeL 论文的具体成功率数值（摘要仅定性表述，正文表格未逐项读）。
2. AWM README 所贴 WebArena 排行榜的**当前**排名。
3. Hindsight 的"独立复现"目前只见其 README 声明，未找到独立报告原文。
4. Letta Code 与 Hermes Agent 均无公开 benchmark 数字。
5. ReMe 插件在 0.2.1-rc.3 上的端到端行为（区间兼容但未实测；本 Phase 0 不做安装）。
6. `fastembed` 在"每日 200 条批量 embed"下的延迟与内存曲线（只测了单条）。