import { openStore } from '../store/db.mjs';
import { decodeSessionLog, parseEvents } from '../lib/zstd.mjs';
import { normalizeSession } from '../collector/normalize.mjs';
import { config } from '../config.mjs';
import { basename, dirname, join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const db = openStore(config.dbPath);

const limits = {
  objectiveChars: config.objectiveChars,
  resultChars: config.resultChars,
  argDigestChars: config.argDigestChars,
  outputHeadChars: config.outputHeadChars,
  outputTailChars: config.outputTailChars,
  maxAttemptsPerEpisode: config.maxAttemptsPerEpisode,
  maxEvidenceRefs: config.maxEvidenceRefs,
};

// 扫**全部磁盘日志**，不只是 collected_file 里的——
// 有 59 条 episode 的源日志在磁盘上但没被登记过（漏登记），只扫已登记的会漏掉它们。
const roots = [config.sessionsRoot, config.archiveRoot].filter(Boolean);
const files = [];
for (const root of roots) {
  if (!existsSync(root)) continue;
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    if (!String(entry.name).endsWith('.jsonl.zstd')) continue;
    files.push({ path: join(entry.parentPath ?? entry.path, entry.name) });
  }
}
files.sort((a, b) => (b.path < a.path ? 1 : -1));
let scanned = 0, fixed = 0;
for (const f of files) {
  let episodes = [];
  try {
    const { text } = decodeSessionLog(f.path);
    const { events } = parseEvents(text);
    episodes = normalizeSession(events, {
      sessionId: basename(dirname(f.path)), machineId: '', project: '', rawBytes: 0,
    }, limits);
  } catch (e) {
    continue;
  }
  for (const ep of episodes) {
    scanned += 1;
    if (!String(ep.result || '').startsWith('FAILED:')) continue;
    const row = db.prepare('SELECT result FROM episode WHERE episode_id = ?').get(ep.episode_id);
    if (!row || String(row.result || '').startsWith('FAILED:')) continue;
    fixed += 1;
    if (apply) {
      db.prepare('UPDATE episode SET result = ? WHERE episode_id = ?')
        .run(ep.result, ep.episode_id);
    }
  }
}
console.log('扫到 episode:', scanned, '，待补失败详情:', fixed);
console.log(apply ? '已落库。' : '（dry-run，未写库）');
db.close();
