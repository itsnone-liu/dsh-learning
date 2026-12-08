import { openStore } from '../store/db.mjs';
import { decodeSessionLog, parseEvents } from '../lib/zstd.mjs';
import { normalizeSession } from '../collector/normalize.mjs';
import { config } from '../config.mjs';
import { basename, dirname } from 'node:path';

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

const files = db.prepare('SELECT path FROM collected_file ORDER BY mtime DESC').all();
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
