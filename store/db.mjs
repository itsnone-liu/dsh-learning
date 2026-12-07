/**
 * SQLite storage for episodes, cognition, shadow recall and five-stage telemetry.
 *
 * Uses `node:sqlite` (built into Node 22.5+, FTS5 compiled in — verified on this
 * host). It is still flagged experimental, so every SQLite call lives behind this
 * module: a future Node change means editing one file, and the derived FTS index
 * is always rebuildable from the base tables (never the only copy of anything).
 *
 * Design notes that matter more than the schema:
 *   - `episode.evidence_refs` is NOT NULL: an episode with no pointer back to the
 *     original log is unreviewable, so we refuse to store one.
 *   - `cognition.status` starts at 'candidate'; only the deterministic gate in
 *     learner/curate.mjs promotes, and it never runs on model output alone.
 *   - `stage_event` exists from day one: the diagnosis showed the current memory
 *     stack cannot answer "was this ever used", which makes any improvement claim
 *     unfalsifiable.
 * @module dsh-learning/store/db
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodeText, encodeQuery, tokenizeBigram, jaccard } from '../lib/bigram.mjs';

const FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS cognition_fts USING fts5(
  doc,
  content='',
  tokenize='unicode61'
);`;

// Episode text index for the researcher loop (docs/08 §3.1 `ep.search`). Contentless
// and derived exactly like cognition_fts: it can be dropped and rebuilt from
// `episode` at any time, so a tokenizer change costs a rebuild, not a migration.
const EPISODE_FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS episode_fts USING fts5(
  doc,
  content='',
  tokenize='unicode61'
);`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episode (
  episode_id    TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  machine_id    TEXT NOT NULL,
  project       TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  objective     TEXT,
  attempts      TEXT,
  result        TEXT,
  outcome       TEXT NOT NULL DEFAULT 'unknown',
  evidence_refs TEXT NOT NULL,
  memory_ids    TEXT,
  raw_bytes     INTEGER NOT NULL DEFAULT 0,
  signal        TEXT,
  observed_at   INTEGER
);
CREATE INDEX IF NOT EXISTS episode_by_session ON episode(session_id);
CREATE INDEX IF NOT EXISTS episode_by_time ON episode(machine_id, project, started_at DESC);
CREATE INDEX IF NOT EXISTS episode_unobserved ON episode(observed_at) WHERE observed_at IS NULL;

CREATE TABLE IF NOT EXISTS cognition (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  scope           TEXT NOT NULL,
  machine_id      TEXT,
  project         TEXT,
  content         TEXT NOT NULL,
  evidence_refs   TEXT NOT NULL,
  counterexamples TEXT,
  related         TEXT,
  supersedes      TEXT,
  status          TEXT NOT NULL DEFAULT 'candidate',
  revision        INTEGER NOT NULL DEFAULT 1,
  confidence      REAL NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  last_recalled_at INTEGER,
  recall_count    INTEGER NOT NULL DEFAULT 0,
  retired_reason  TEXT
);
CREATE INDEX IF NOT EXISTS cognition_status ON cognition(status, kind);
CREATE INDEX IF NOT EXISTS cognition_scope ON cognition(scope, machine_id, project);

${FTS_DDL}

CREATE TABLE IF NOT EXISTS recall_shadow (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  session_id  TEXT,
  query       TEXT NOT NULL,
  picked      TEXT NOT NULL,
  chars       INTEGER NOT NULL,
  would_inject INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS stage_event (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  episode_id   TEXT,
  cognition_id TEXT,
  stage        TEXT NOT NULL,
  signal       TEXT,
  value        REAL
);
CREATE INDEX IF NOT EXISTS stage_event_stage ON stage_event(stage, at DESC);

-- One row per session whose episodes have been learned as a unit (docs/08 §2.3).
-- learned_until is the max ended_at of the episodes covered: a session is only
-- re-learned when it grows past that watermark, which is what makes the nightly
-- run O(new work) instead of O(history).
CREATE TABLE IF NOT EXISTS sessions_learned (
  session_id      TEXT PRIMARY KEY,
  machine_id      TEXT NOT NULL,
  project         TEXT NOT NULL,
  learned_until   INTEGER NOT NULL,
  episodes_learned INTEGER NOT NULL DEFAULT 0,
  learned_at      INTEGER NOT NULL,
  digest_mode     TEXT,
  notes           TEXT
);

-- Every research turn is kept: the question the model asked (its own words), the
-- tool it chose, what came back, and the conclusion. Without this, "the associator
-- works" is unfalsifiable (docs/08 §3.4).
CREATE TABLE IF NOT EXISTS research_trail (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  seed_kind    TEXT,
  seed_ref     TEXT,
  question     TEXT,
  round        INTEGER NOT NULL DEFAULT 0,
  tool         TEXT,
  args         TEXT,
  hits         INTEGER,
  note         TEXT,
  conclusion   TEXT,
  cognition_id TEXT
);
CREATE INDEX IF NOT EXISTS research_trail_seed ON research_trail(seed_ref, at DESC);

CREATE TABLE IF NOT EXISTS checkpoint (
  machine_id TEXT NOT NULL,
  project    TEXT NOT NULL,
  last_time  INTEGER NOT NULL DEFAULT 0,
  last_session TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project)
);

-- 2026-12-07 修 P1-3 的第二版：水位线（last_time）语义**不适用于乱序回填**。
--
-- 症状：回填 984 个归档会话时，轮 0 inserted 523，轮 1-7 inserted 全是 0——
-- 每轮都重新处理同一批文件，永远推进不了。
--
-- 原因：checkpoint 记的是 MAX(last_time)。回填按 mtime **升序**处理旧文件
-- （降序会卡住，见 collector/collect.mjs 的排序注释），但升序处理旧文件
-- **不会让 MAX(last_time) 前进**——水位线只对"单调递增的新文件流"有效。
-- 于是那些文件永远被判定为 stale，每轮重跑。
--
-- 正确做法：显式记录**已采集的文件路径**。这是幂等去重的真实依据
-- （episode_id 去重只是结果，不是判据）。
CREATE TABLE IF NOT EXISTS collected_file (
  path       TEXT PRIMARY KEY,
  machine_id TEXT,
  project    TEXT,
  mtime      REAL,
  size       INTEGER,
  episodes   INTEGER DEFAULT 0,
  collected_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collected_file_machine ON collected_file(machine_id);
`;

export function openStore(dbPath, { readonly = false } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly: readonly });
  if (!readonly) {
    db.exec(SCHEMA);
    db.exec(EPISODE_FTS_DDL);
    migrate(db);
  }
  return db;
}

/**
 * In-place migrations for columns added after a table shipped.
 *
 * learn_state answers the review's §4: a session whose episodes are all "observed"
 * is not necessarily "understood". Four states, set at write time:
 *   understood - the model produced candidates, or explicitly said NONE on full input
 *   partial    - part of the input was refused by the provider (blockedChunks > 0)
 *   blocked    - the provider refused everything; nothing was learned
 *   empty      - nothing observable (all turns were empty/aborted)
 */
function migrate(db) {
  const cols = db.prepare('SELECT name FROM pragma_table_info(?)').all('sessions_learned').map((r) => r.name);
  if (!cols.includes('learn_state')) db.exec("ALTER TABLE sessions_learned ADD COLUMN learn_state TEXT");
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}

/** Upsert one episode. Returns 'inserted' | 'updated' | 'unchanged'. */
export function upsertEpisode(db, ep) {
  const existing = db
    .prepare('SELECT episode_id, ended_at, result, outcome FROM episode WHERE episode_id = ?')
    .get(ep.episode_id);
  if (existing) {
    if (existing.ended_at === ep.ended_at && existing.outcome === ep.outcome
        && existing.result === ep.result) {
      return 'unchanged';
    }
    db.prepare(
      `UPDATE episode SET ended_at=?, objective=?, attempts=?, result=?, outcome=?,
         evidence_refs=?, raw_bytes=? WHERE episode_id=?`,
    ).run(ep.ended_at, ep.objective, ep.attempts, ep.result, ep.outcome,
      ep.evidence_refs, ep.raw_bytes, ep.episode_id);
    return 'updated';
  }
  db.prepare(
    `INSERT INTO episode(episode_id, session_id, machine_id, project, started_at, ended_at,
       objective, attempts, result, outcome, evidence_refs, memory_ids, raw_bytes, signal)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(ep.episode_id, ep.session_id, ep.machine_id, ep.project, ep.started_at, ep.ended_at,
    ep.objective, ep.attempts, ep.result, ep.outcome, ep.evidence_refs, ep.memory_ids ?? null,
    ep.raw_bytes, ep.signal ?? null);
  return 'inserted';
}

/** Insert a cognition row + its FTS index entry. */
export function insertCognition(db, rec) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO cognition(id, kind, scope, machine_id, project, content, evidence_refs,
       counterexamples, related, supersedes, status, revision, confidence, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(rec.id, rec.kind, rec.scope, rec.machine_id ?? null, rec.project ?? null, rec.content,
    rec.evidence_refs, rec.counterexamples ?? null, rec.related ?? null, rec.supersedes ?? null,
    rec.status ?? 'candidate', 1, rec.confidence ?? 0, now, now);
  indexCognition(db, rec);
  return rec.id;
}

function indexCognition(db, rec) {
  const doc = encodeText(rec.content, rec.kind, rec.scope, rec.project ?? '');
  db.prepare("INSERT INTO cognition_fts(rowid, doc) VALUES((SELECT rowid FROM cognition WHERE id=?), ?)")
    .run(rec.id, doc);
}

/**
 * Rebuild the derived FTS index from base rows.
 *
 * The index is `content=''` (contentless): FTS5 refuses DELETE on it, so a rebuild
 * DROPs and recreates instead. That is the whole point of keeping it derived — it
 * can always be regenerated from `cognition`, and a schema/tokenizer change costs
 * one rebuild rather than a migration.
 */
export function rebuildIndex(db) {
  db.exec('DROP TABLE IF EXISTS cognition_fts');
  db.exec(FTS_DDL);
  const rows = db.prepare('SELECT id, content, kind, scope, project FROM cognition').all();
  for (const r of rows) {
    db.prepare('INSERT INTO cognition_fts(rowid, doc) VALUES((SELECT rowid FROM cognition WHERE id=?), ?)')
      .run(r.id, encodeText(r.content, r.kind, r.scope, r.project ?? ''));
  }
  return rows.length;
}

/**
 * Deterministic near-duplicate lookup: returns the closest existing row above
 * `threshold` (0 when none). Used both to reinforce (same understanding seen
 * again) and to refuse redundant writes.
 */
export function findNearDuplicate(db, content, { scope, machine_id = null, project = null, threshold = 0.7 } = {}) {
  const rows = db
    .prepare(
      `SELECT id, content, scope, machine_id, project, status FROM cognition
        WHERE status IN ('candidate','active') AND scope = ?
          AND (machine_id IS NULL OR machine_id = ?)`,
    )
    .all(scope, machine_id ?? '');
  const target = new Set(tokenizeBigram(content));
  let best = null;
  for (const row of rows) {
    const sim = jaccard(target, new Set(tokenizeBigram(row.content)));
    if (sim >= threshold && (!best || sim > best.sim)) best = { ...row, sim };
  }
  return best;
}

/** FTS + scope-filtered recall. Returns rows with a match score. */
export function searchCognition(db, query, { limit = 10, machine_id = null, project = null } = {}) {
  const expr = encodeQuery(query);
  if (expr === '') return [];
  const rows = db
    .prepare(
      `SELECT c.id, c.kind, c.scope, c.machine_id, c.project, c.content, c.status,
              c.confidence, c.last_recalled_at, c.recall_count, bm25(cognition_fts) AS score
         FROM cognition_fts
         JOIN cognition c ON c.rowid = cognition_fts.rowid
        WHERE cognition_fts MATCH ? AND c.status = 'active'
        ORDER BY score LIMIT ?`,
    )
    .all(expr, limit * 4);
  const visible = rows.filter((r) => scopeVisible(r, { machine_id, project }));
  return visible.slice(0, limit);
}

/**
 * Hard visibility rules — the fix for the diagnosis finding "F3/F5: no machine
 * dimension, project-domain filter hides cross-project knowledge".
 *   machine scope : only the same machine (never leak another host's paths)
 *   project scope : same machine AND same project
 *   user scope    : everywhere
 */
export function scopeVisible(row, { machine_id = null, project = null } = {}) {
  if (row.scope === 'user') return true;
  if (row.scope === 'machine') return row.machine_id === machine_id;
  if (row.scope === 'project') {
    return row.machine_id === machine_id && (row.project === project || row.project === '*');
  }
  return false;
}

export function recordStage(db, { episode_id = null, cognition_id = null, stage, signal = null, value = null }) {
  db.prepare('INSERT INTO stage_event(at, episode_id, cognition_id, stage, signal, value) VALUES(?,?,?,?,?,?)')
    .run(Date.now(), episode_id, cognition_id, stage, signal, value);
}

export function stageCounts(db) {
  return db.prepare('SELECT stage, COUNT(*) AS n FROM stage_event GROUP BY stage').all();
}

export function listUnobservedEpisodes(db, limit = 20) {
  return db
    .prepare('SELECT * FROM episode WHERE observed_at IS NULL ORDER BY started_at ASC LIMIT ?')
    .all(limit);
}

export function markEpisodeObserved(db, episodeId) {
  db.prepare('UPDATE episode SET observed_at = ? WHERE episode_id = ?').run(Date.now(), episodeId);
}

export function getCheckpoint(db, machineId, project) {
  return db.prepare('SELECT * FROM checkpoint WHERE machine_id=? AND project=?').get(machineId, project);
}

export function setCheckpoint(db, machineId, project, { last_time, last_session = null }) {
  db.prepare(
    `INSERT INTO checkpoint(machine_id, project, last_time, last_session, updated_at)
     VALUES(?,?,?,?,?)
     ON CONFLICT(machine_id, project) DO UPDATE SET
       last_time = MAX(checkpoint.last_time, excluded.last_time),
       last_session = excluded.last_session,
       updated_at = excluded.updated_at`,
  ).run(machineId, project, last_time, last_session, Date.now());
}

// ── 已采集文件登记（2026-12-07）────────────────────────────────────────
// 水位线（checkpoint.last_time）只对"单调递增的新文件流"有效；
// 乱序回填（按 mtime 升序补旧文件）不会让水位线前进 → 回填卡死。
// 显式登记路径才是幂等去重的真实依据。

export function markFileCollected(db, path, { machine_id = null, project = null, mtime = 0, size = 0, episodes = 0 }) {
  db.prepare(
    `INSERT INTO collected_file(path, machine_id, project, mtime, size, episodes, collected_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(path) DO UPDATE SET
       episodes = excluded.episodes,
       collected_at = excluded.collected_at`,
  ).run(path, machine_id, project, mtime, size, episodes, Date.now());
}

export function collectedPaths(db, machineId = null) {
  const rows = machineId
    ? db.prepare('SELECT path FROM collected_file WHERE machine_id = ? OR machine_id IS NULL').all(machineId)
    : db.prepare('SELECT path FROM collected_file').all();
  return new Set(rows.map((r) => r.path));
}

export function collectedFileStats(db) {
  const row = db.prepare(
    'SELECT COUNT(*) AS n, COALESCE(SUM(episodes),0) AS eps FROM collected_file',
  ).get();
  return { files: row.n, episodes: row.eps };
}
// ─────────────────────────── session units (docs/08 §2) ───────────────────────────

/**
 * Sessions that still have unlearned work.
 *
 * A session is pending when (a) it has episodes that were never observed, or
 * (b) it grew past its `sessions_learned.learned_until` watermark. Ordering is by
 * most recent activity so a nightly run with a small limit still learns today's
 * work first (backfill passes an explicit `order: 'oldest'` instead).
 */
export function listPendingSessions(db, { limit = 8, order = 'recent', minEpisodes = 1 } = {}) {
  const dir = order === 'oldest' ? 'ASC' : 'DESC';
  return db.prepare(
    `SELECT e.session_id, e.project, e.machine_id,
            COUNT(*)                        AS episodes,
            SUM(CASE WHEN e.observed_at IS NULL THEN 1 ELSE 0 END) AS unobserved,
            MIN(e.started_at)               AS first_at,
            MAX(e.ended_at)                 AS last_at,
            MAX(sl.learned_until)           AS learned_until
       FROM episode e
       LEFT JOIN sessions_learned sl ON sl.session_id = e.session_id
      WHERE COALESCE(sl.learned_until, 0) < COALESCE(e.ended_at, e.started_at)
      GROUP BY e.session_id, e.project, e.machine_id
     HAVING COUNT(*) >= ?
      ORDER BY MAX(e.ended_at) ${dir}
      LIMIT ?`,
  ).all(minEpisodes, limit);
}

/** Episodes of one session, oldest first — the unit's raw material. */
export function sessionEpisodes(db, sessionId) {
  return db.prepare(
    'SELECT * FROM episode WHERE session_id = ? ORDER BY started_at ASC, episode_id ASC',
  ).all(sessionId);
}

/** Unobserved episodes of one session (incremental mode). */
export function sessionEpisodesAfter(db, sessionId, after = 0) {
  return db.prepare(
    `SELECT * FROM episode WHERE session_id = ? AND COALESCE(ended_at, started_at) > ?
      ORDER BY started_at ASC, episode_id ASC`,
  ).all(sessionId, after);
}

export function getSessionLearned(db, sessionId) {
  return db.prepare('SELECT * FROM sessions_learned WHERE session_id = ?').get(sessionId) ?? null;
}

export function markSessionLearned(db, {
  session_id, machine_id, project, learned_until, episodes_learned, digest_mode = null,
  notes = null, learn_state = 'understood',
}) {
  db.prepare(
    `INSERT INTO sessions_learned(session_id, machine_id, project, learned_until,
       episodes_learned, learned_at, digest_mode, notes, learn_state)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(session_id) DO UPDATE SET
       learned_until = MAX(sessions_learned.learned_until, excluded.learned_until),
       episodes_learned = sessions_learned.episodes_learned + excluded.episodes_learned,
       learned_at = excluded.learned_at,
       digest_mode = excluded.digest_mode,
       notes = excluded.notes,
       learn_state = excluded.learn_state`,
  ).run(session_id, machine_id, project, learned_until, episodes_learned, Date.now(), digest_mode, notes, learn_state);
}

// ─────────────────────── episode text index (docs/08 §3.1) ───────────────────────

/**

 * Keep the derived episode index in step with the base table.
 *
 * A contentless FTS5 table cannot be updated or deleted row-by-row, so surgery on
 * one episode is not an option: we track how many rows were indexed and rebuild
 * wholesale when the counts diverge. Measured cost on 622 episodes: well under a
 * second, and it runs once per nightly/research process, not per episode.
 */
export function ensureEpisodeIndex(db, { force = false } = {}) {
  const live = db.prepare('SELECT COUNT(*) AS c FROM episode').get().c;
  const indexed = Number(getMeta(db, 'episode_index_rows', '-1'));
  if (!force && indexed === live) return 0;
  const built = rebuildEpisodeIndex(db);
  setMeta(db, 'episode_index_rows', built);
  return built;
}

/** Rebuild the derived episode index from base rows (contentless FTS: drop + recreate). */
export function rebuildEpisodeIndex(db, { batch = 500 } = {}) {
  db.exec('DROP TABLE IF EXISTS episode_fts');
  db.exec(EPISODE_FTS_DDL);
  const rows = db.prepare(
    'SELECT rowid, episode_id, objective, attempts, result, project FROM episode ORDER BY rowid',
  ).all();
  const stmt = db.prepare('INSERT INTO episode_fts(rowid, doc) VALUES(?, ?)');
  let n = 0;
  for (const r of rows) {
    stmt.run(r.rowid, encodeText(r.objective ?? '', r.attempts ?? '', r.result ?? '', r.project ?? ''));
    if (++n % batch === 0) db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }
  return n;
}

/**
 * Search historical episodes. This is the primitive the researcher loop is given
 * (`ep.search`); it deliberately does NOT decide relevance by itself — it returns
 * ranked hits and lets the model interpret them.
 */
export function searchEpisodes(db, query, { limit = 10, project = null } = {}) {
  const expr = encodeQuery(query);
  if (expr === '') return [];
  const rows = db.prepare(
    `SELECT e.episode_id, e.session_id, e.project, e.started_at, e.outcome,
            e.objective, e.result, bm25(episode_fts) AS score
       FROM episode_fts
       JOIN episode e ON e.rowid = episode_fts.rowid
      WHERE episode_fts MATCH ?
        AND (? IS NULL OR e.project = ?)
      ORDER BY score LIMIT ?`,
  ).all(expr, project, project, limit);
  return rows;
}


// ────────────────────────────── research trail (docs/08 §3.4) ──────────────────────────────

export function recordTrail(db, {
  seed_kind = null, seed_ref = null, question = null, round = 0,
  tool = null, args = null, hits = null, note = null, conclusion = null, cognition_id = null,
}) {
  db.prepare(
    `INSERT INTO research_trail(at, seed_kind, seed_ref, question, round, tool, args, hits, note, conclusion, cognition_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(Date.now(), seed_kind, seed_ref, question, round, tool,
    args == null ? null : JSON.stringify(args), hits, note, conclusion, cognition_id);
}

export function listTrail(db, { seedRef = null, limit = 200 } = {}) {
  return seedRef
    ? db.prepare('SELECT * FROM research_trail WHERE seed_ref = ? ORDER BY id ASC LIMIT ?').all(seedRef, limit)
    : db.prepare('SELECT * FROM research_trail ORDER BY id DESC LIMIT ?').all(limit);
}

/** Coverage vs comprehension (review §4): the four learning states, counted. */
export function learnStateCounts(db) {
  return db.prepare(
    'SELECT COALESCE(learn_state, ?) AS state, COUNT(*) AS n, SUM(episodes_learned) AS episodes FROM sessions_learned GROUP BY state',
  ).all('unknown');
}


export function getCognitionById(db, id) {
  return db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
            confidence, revision, counterexamples, retired_reason
       FROM cognition WHERE id = ?`,
  ).get(String(id)) ?? null;
}


/**
 * One-off: infer learn_state for sessions learned before the column existed.
 *
 * Deterministic and conservative: a session is 'understood' only if a stored
 * cognition actually cites one of its turns; 'blocked' if the digest was refused;
 * everything else is 'nothing' (processed, no knowledge extracted). Runs once, then
 * a meta flag stops it.
 */
export function backfillLearnState(db, { force = false } = {}) {
  if (!force && getMeta(db, 'learn_state_backfilled', '0') === '1') return 0;
  const sessions = db.prepare('SELECT session_id, digest_mode FROM sessions_learned WHERE learn_state IS NULL').all();
  const cited = new Set();
  for (const row of db.prepare('SELECT evidence_refs FROM cognition').all()) {
    let refs = [];
    try { refs = JSON.parse(row.evidence_refs ?? '[]'); } catch { refs = []; }
    for (const r of refs) {
      const sid = typeof r === 'string' ? r.split(':')[0] : r?.session_id;
      if (sid) cited.add(sid);
    }
  }
  let n = 0;
  for (const s of sessions) {
    const state = s.digest_mode === 'blocked' ? 'blocked' : (cited.has(s.session_id) ? 'understood' : 'nothing');
    db.prepare('UPDATE sessions_learned SET learn_state = ? WHERE session_id = ?').run(state, s.session_id);
    n += 1;
  }
  setMeta(db, 'learn_state_backfilled', '1');
  return n;
}
