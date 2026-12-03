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

CREATE TABLE IF NOT EXISTS checkpoint (
  machine_id TEXT NOT NULL,
  project    TEXT NOT NULL,
  last_time  INTEGER NOT NULL DEFAULT 0,
  last_session TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine_id, project)
);
`;

export function openStore(dbPath, { readonly = false } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly: readonly });
  if (!readonly) db.exec(SCHEMA);
  return db;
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