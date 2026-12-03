#!/usr/bin/env node
/**
 * CLI: evaluator report — the five stages plus the baseline the whole project is
 * judged against (docs/05, docs/04 §9).
 *
 * The important number is `repeatExploration`: the same failing command shape hit
 * again inside the window, in the same project. That is what "learning worked"
 * must move; candidate counts are vanity metrics.
 *
 *   node cli/report.mjs [--days 7] [--json]
 */
import { config } from '../config.mjs';
import { openStore, stageCounts } from '../store/db.mjs';
import { machineId } from '../collector/collect.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1] ?? true;
}

const days = Number(arg('days', 7));
const since = Date.now() - days * 86_400_000;
const db = openStore(config.dbPath, { readonly: false });
const machine = machineId();

const episodes = db.prepare(
  'SELECT episode_id, project, started_at, outcome, attempts, signal FROM episode WHERE started_at >= ?',
).all(since);

// Repeat-exploration baseline: identical (project, fingerprint) that failed more
// than once inside the window. This is measurable without any model involvement.
const seen = new Map();
let repeated = 0;
const repeatedDetail = [];
for (const ep of episodes) {
  let attempts = [];
  try { attempts = JSON.parse(ep.attempts ?? '[]'); } catch { attempts = []; }
  for (const a of attempts) {
    if (!a?.digest) continue;
    const key = `${ep.project}|${a.digest}`;
    const first = seen.get(key);
    if (first === undefined) { seen.set(key, ep.started_at); continue; }
    if (ep.started_at - first <= days * 86_400_000) {
      repeated += 1;
      if (repeatedDetail.length < 10) {
        repeatedDetail.push({ project: ep.project, digest: a.digest, first_at: first, again_at: ep.started_at, episode: ep.episode_id });
      }
    }
  }
}

const countOf = (table) => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
const cognitionByStatus = db.prepare('SELECT status, COUNT(*) n FROM cognition GROUP BY status').all();
const activeChars = db.prepare("SELECT COALESCE(SUM(LENGTH(content)),0) c FROM cognition WHERE status='active'").get().c;
const shadow = db.prepare('SELECT COUNT(*) n, COALESCE(AVG(chars),0) c FROM recall_shadow WHERE at >= ?').get(since);
const shadowRows = db.prepare('SELECT picked FROM recall_shadow WHERE at >= ? ORDER BY at DESC LIMIT 50').all(since);

const report = {
  window_days: days,
  machine,
  store: {
    episodes: countOf('episode'),
    episodesInWindow: episodes.length,
    cognition: cognitionByStatus,
    activeChars,
    activeCharBudget: config.activeMaxChars,
  },
  stages: Object.fromEntries(stageCounts(db).map((r) => [r.stage, r.n])),
  recallShadow: { calls: shadow.n, avgChars: Math.round(shadow.c ?? 0),
    sampleIds: shadowRows.flatMap((r) => { try { return JSON.parse(r.picked).map((p) => p.id); } catch { return []; } }).slice(0, 5) },
  repeatExploration: {
    repeats: repeated,
    detail: repeatedDetail,
    note: '同一 (project, tool-call fingerprint) 在窗口内重复出现且此前已失败过——这是"学习是否减少无效重复探索"的基线指标',
  },
  outcomeMix: db.prepare('SELECT outcome, COUNT(*) n FROM episode WHERE started_at >= ? GROUP BY outcome').all(since),
};

console.log(JSON.stringify(report, null, 2));