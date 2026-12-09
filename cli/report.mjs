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
import { openStore, stageCounts, noteCounts } from '../store/db.mjs';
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
  // 认知线索（方案 §5-2）。它们是**研究材料**，不是认知——
  // 所以单独列，不混进 store.cognition 里（那会让人误以为它们已被验证）。
  cognitionNotes: Object.fromEntries(noteCounts(db).map((r) => [r.status, r.n])),
  recallShadow: { calls: shadow.n, avgChars: Math.round(shadow.c ?? 0),
    sampleIds: shadowRows.flatMap((r) => { try { return JSON.parse(r.picked).map((p) => p.id); } catch { return []; } }).slice(0, 5) },
  repeatExploration: {
    repeats: repeated,
    detail: repeatedDetail,
    note: '同一 (project, tool-call fingerprint) 在窗口内重复出现且此前已失败过——这是"学习是否减少无效重复探索"的基线指标',
  },
  outcomeMix: db.prepare('SELECT outcome, COUNT(*) n FROM episode WHERE started_at >= ? GROUP BY outcome').all(since),
};

// ─────────────────────────── acceptance (review 2026-12-03-2 §5) ───────────────────────────
//
// The four questions the project is actually judged by. Every number here is
// falsifiable from the store; none of them is "how many memories did we write".

const repeatsIn = (daysBack, offsetDays) => {
  const to = Date.now() - offsetDays * 86_400_000;
  const from = to - daysBack * 86_400_000;
  const pool = db.prepare(
    'SELECT project, started_at, attempts FROM episode WHERE started_at >= ? AND started_at < ?',
  ).all(from, to);
  const seen = new Map();
  let n = 0;
  for (const ep of pool) {
    let attempts = [];
    try { attempts = JSON.parse(ep.attempts ?? '[]'); } catch { attempts = []; }
    for (const a of attempts) {
      if (!a?.digest) continue;
      const key = `${ep.project}|${a.digest}`;
      const first = seen.get(key);
      if (first === undefined) { seen.set(key, ep.started_at); continue; }
      if (ep.started_at - first <= daysBack * 86_400_000) n += 1;
    }
  }
  return n;
};

// Q1: is the same mistake still happening? (trend, not a single number)
const repeatLast = repeatsIn(days, 0);
const repeatPrev = repeatsIn(days, days);

// Q2: are similar problems across different tasks recognised as similar?
// Computed in JS on purpose: evidence refs are objects ({"session_id":..}), and
// json_each over them in SQLite turned out to be both fragile and unreadable.
const crossProject = (() => {
  const rows = db.prepare("SELECT id, evidence_refs FROM cognition WHERE status IN ('active','candidate')").all();
  let n = 0;
  for (const r of rows) {
    let refs = [];
    try { refs = JSON.parse(r.evidence_refs ?? '[]'); } catch { refs = []; }
    const sessions = [...new Set(refs.map((x) => (typeof x === 'string' ? x.split(':')[0] : x?.session_id)).filter(Boolean))];
    if (sessions.length < 2) continue;
    const projects = db.prepare(
      `SELECT COUNT(DISTINCT project) c FROM episode WHERE session_id IN (${sessions.map(() => '?').join(',')})`,
    ).get(...sessions).c;
    if (projects >= 2) n += 1;
  }
  return n;
})();

// Q3: does knowledge learned from SUCCESS transfer? (open sample -> cognition rate)
const openSeeds = db.prepare("SELECT COUNT(DISTINCT seed_ref) n FROM research_trail WHERE seed_kind='open_sample'").get().n;
const openLearned = db.prepare(
  `SELECT COUNT(DISTINCT seed_ref) n FROM research_trail
    WHERE seed_kind='open_sample' AND cognition_id IS NOT NULL`,
).get().n;

// Q4: is existing knowledge revised by later experience?
const revised = db.prepare('SELECT COUNT(*) n FROM cognition WHERE revision > 1').get().n;
const retired = db.prepare("SELECT COUNT(*) n FROM cognition WHERE status='retired'").get().n;
const refineRounds = db.prepare(
  "SELECT COUNT(*) n FROM research_trail WHERE conclusion='NEW_COGMENT' AND note LIKE '%REFINE%'",
).get().n;

report.learning = {
  learnStates: Object.fromEntries(db.prepare(
    'SELECT COALESCE(learn_state, ?) s, COUNT(*) n FROM sessions_learned GROUP BY s',
  ).all('unknown').map((r) => [r.s, r.n])),
  research: {
    trailRows: countOf('research_trail'),
    conclusions: Object.fromEntries(db.prepare(
      'SELECT conclusion, COUNT(*) n FROM research_trail WHERE conclusion IS NOT NULL GROUP BY conclusion',
    ).all().map((r) => [r.conclusion, r.n])),
  },
};

report.acceptance = {
  Q1_same_mistake_repeating: {
    thisWindow: repeatLast, previousWindow: repeatPrev,
    trend: repeatPrev === 0 ? 'no_baseline' : (repeatLast < repeatPrev ? 'improving' : repeatLast > repeatPrev ? 'worsening' : 'flat'),
    note: '同一 (project, 命令指纹) 在窗口内重复出现的次数；Phase 2 要压下去的就是这个数',
  },
  Q2_cross_task_recognition: {
    cognitionsCoveringTwoOrMoreProjects: crossProject,
    note: '证据横跨 ≥2 个项目的认知条数：这才是"发现不同任务里的同一个问题"的证据',
  },
  Q3_success_transfers: {
    openSampleSeeds: openSeeds, openSampleWithCognition: openLearned,
    conversion: openSeeds ? Number((openLearned / openSeeds).toFixed(2)) : null,
    note: '成功工作（开放抽样）里真正产出认知的比例；0 说明只从失败学',
  },
  Q4_knowledge_revised: {
    revisions: revised, retired, refineConcludingRounds: refineRounds,
    note: '后经历修正既有认知的证据：revision>1、被 RETIRE、研究者给出 REFINE',
  },
};

console.log(JSON.stringify(report, null, 2));