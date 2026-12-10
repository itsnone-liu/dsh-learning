/**
 * 自查：处暑体系 A 接入的完整状态。
 *
 * ⚠️ 检测注入**必须**精确到消息事件 + source.kind。
 * 用 `grep 'dsh-evolve'` 会把自己命令行里的字符串算进去（假阳性）。
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore } from '../store/db.mjs';

const SESSIONS = '/root/.dsh/sessions';
const DB = '/root/.dsh-learning/learning.db';

function* sessionFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sessionFiles(p);
    else if (e.name === 'session.v4.jsonl.zstd') yield p;
  }
}

const files = [...sessionFiles(SESSIONS)]
  .map((p) => ({ p, m: statSync(p).mtime }))
  .sort((a, b) => b.m - a.m).slice(0, 6);

let evCount = 0, a1Count = 0, migInjected = 0;
const samples = [];

for (const { p } of files) {
  const raw = execFileSync('zstd', ['-dc', p], { maxBuffer: 1 << 28 }).toString('utf8');
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== 'user/message') continue;
    const src = d.data?.source ?? {};
    if (src.kind === 'plugin:dsh-evolve') evCount += 1;
    if (src.kind === 'plugin:dsh-feishu-a1') {
      a1Count += 1;
      const ids = String(src.summary ?? '');
      if (ids.includes('mig_')) migInjected += 1;
      if (samples.length < 3) samples.push({ seq: d.seq, ids: ids.slice(0, 70) });
    }
  }
}

const db = openStore(DB, { readonly: true });
const q = (s) => db.prepare(s).get();
const counts = db.prepare("SELECT COUNT(*) n FROM cognition WHERE id LIKE 'mig_%'").get().n;
const recall = q('SELECT SUM(recall_count>0) a, SUM(injected_count>0) b FROM cognition');

console.log('── 注入（最近 6 个会话，精确到消息事件）──');
console.log(`  evolve 注入: ${evCount}   体系 A 注入: ${a1Count}   其中带导入记忆: ${migInjected}`);
for (const s of samples) console.log(`    seq ${s.seq}: ${s.ids}`);
console.log('── 记忆库 ──');
console.log(`  cognition ${q('SELECT COUNT(*) n FROM cognition').n}（导入 ${counts}）| episode ${q('SELECT COUNT(*) n FROM episode').n}`);
console.log(`  被真实召回过 ${recall.a ?? 0} 条 | 被注入过 ${recall.b ?? 0} 条`);
db.close();

// ── ④ 精确的注入检测（只看消息事件 + source.kind）──────────────────
const zstdOut = execFileSync('bash', ['-lc', `
  for f in $(ls -t /root/.dsh/sessions/*/*/session.v4.jsonl.zstd 2>/dev/null | head -5); do
    zstd -dc "$f" 2>/dev/null | python3 -c "
import json,sys,datetime
ev=[]; a1=[]
for line in sys.stdin:
    line=line.strip()
    if not line: continue
    try: d=json.loads(line)
    except: continue
    if d.get('type')!='user/message': continue
    src=(d.get('data') or {}).get('source') or {}
    k=src.get('kind')
    if k=='plugin:dsh-evolve': ev.append(d.get('at') or d.get('time') or 0)
    elif k=='plugin:dsh-feishu-a1': a1.append(d.get('at') or d.get('time') or 0)
f=lambda t: datetime.datetime.fromtimestamp(t/1000).strftime('%H:%M:%S') if t else '?'
print('  evolve 注入:', len(ev), '| 最后:', f(max(ev)) if ev else '无')
print('  a1 注入    :', len(a1), '| 最后:', f(max(a1)) if a1 else '无')
"
  done
`], { encoding: 'utf8' });