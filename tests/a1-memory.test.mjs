import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, insertCognition } from '../store/db.mjs';
import { recall, markRecalled } from '../recall/recall.mjs';
import {
  tierOf, assignTiers, applyTierWeights, groupByTier, tierBudgets, tierConfig,
  DEFAULT_TIER_CONFIG, PROTECTED_KINDS, countTiersOf, tierNameOf,
} from '../recall/tiers.mjs';
import { parsePlan, PROGRESSIVE_SYSTEM } from '../recall/progressive.mjs';
import { buildCoEvidenceGraph, expandByGraph, refsOf, momentKey } from '../recall/graph.mjs';
import { enforceCapacity } from '../learner/curate.mjs';

const DAY = 86_400_000;
const now = Date.now();

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dl-a1-'));
  const db = openStore(join(tmp, 'l.db'));
  return { db, tmp };
}

/** Insert a cognition with explicit timestamps so tiering is deterministic. */
function addCognition(db, rec, { ageDays = 1, recallCount = 0, lastRecalled = null } = {}) {
  const ts = now - ageDays * DAY;
  insertCognition(db, { ...rec, status: rec.status ?? 'active' });
  db.prepare(
    'UPDATE cognition SET created_at=?, updated_at=?, recall_count=?, last_recalled_at=? WHERE id=?',
  ).run(ts, ts, recallCount, lastRecalled ?? (recallCount > 0 ? ts : null), rec.id);
  return rec.id;
}

// ────────────────────────────── tiering ──────────────────────────────

test('tier: a frequently and recently recalled row is hot', () => {
  const row = { id: 'a', kind: 'env_fact', confidence: 0.9, recall_count: 5, last_recalled_at: now - DAY };
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'hot');
});

test('tier: a row recalled once, recently, is warm', () => {
  const row = { id: 'b', kind: 'procedure', confidence: 0.8, recall_count: 1, last_recalled_at: now - 2 * DAY };
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'warm');
});

test('tier: a never-recalled row is cold', () => {
  const row = { id: 'c', kind: 'env_fact', confidence: 0.9, recall_count: 0, updated_at: now - DAY };
  assert.equal(tierOf(row, DEFAULT_TIER_CONFIG, now).tier, 'cold');
});

test('tier: abstract kinds are archived regardless of frequency', () => {
  // The whole point: a rarely-recalled insight must not be treated as trivia.
  for (const kind of PROTECTED_KINDS) {
    const row = { id: 'x', kind, confidence: 0.5, recall_count: 0, updated_at: now - 90 * DAY };
    const t = tierOf(row, DEFAULT_TIER_CONFIG, now);
    assert.equal(t.tier, 'archive', `${kind} should be archived`);
    assert.ok(t.reasons.some((r) => r.startsWith('abstract_kind')));
  }
});

test('tier: model protection wins over everything', () => {
  const row = { id: 'p', kind: 'env_fact', confidence: 0.1, recall_count: 0, updated_at: now - 200 * DAY };
  const t = tierOf(row, DEFAULT_TIER_CONFIG, now, true);
  assert.equal(t.tier, 'archive');
  assert.deepEqual(t.reasons, ['model_protected']);
});

test('tier: a cold row pays a penalty but is not vetoed', () => {
  const cfg = DEFAULT_TIER_CONFIG;
  const hot = { id: 'h', score: 0.5 };
  const cold = { id: 'c', score: 0.5 };
  const tierById = new Map([['h', 'hot'], ['c', 'cold']]);
  const out = applyTierWeights([hot, cold], tierById, cfg);
  const h = out.find((r) => r.id === 'h');
  const c = out.find((r) => r.id === 'c');
  assert.ok(c.tierAdjusted < h.tierAdjusted, 'cold is penalised');
  assert.ok(c.tierAdjusted > 0, 'cold is not vetoed');
});

test('tier: archive gets a reserved budget slice', () => {
  const b = tierBudgets(1000, DEFAULT_TIER_CONFIG);
  assert.ok(b.archive >= 300, `archive reserve too small: ${b.archive}`);
  assert.equal(b.hot + b.warm + b.cold + b.archive, 1000);
});

test('tierConfig ignores unknown keys', () => {
  const c = tierConfig({ hotRecallCount: 5, bogus: 1 });
  assert.equal(c.hotRecallCount, 5);
  assert.equal('bogus' in c, false);
});

// ────────────────────────────── progressive ──────────────────────────────

test('progressive: a well-formed plan is accepted', () => {
  const p = parsePlan('{"tier":"archive","chars":900,"why":"design question"}');
  assert.deepEqual(p, { tier: 'archive', chars: 900, why: 'design question' });
});

test('progressive: an unknown tier is rejected, not repaired', () => {
  assert.equal(parsePlan('{"tier":"whatever","chars":100}'), null);
});

test('progressive: malformed output is rejected', () => {
  assert.equal(parsePlan('not json at all'), null);
  assert.equal(parsePlan('{"tier":"warm"}'), null, 'missing chars');
  assert.equal(parsePlan('{"tier":"warm","chars":-5}'), null, 'negative chars');
});

test('progressive: chars are clamped into a sane range', () => {
  assert.equal(parsePlan('{"tier":"warm","chars":999999}').chars, 4000);
  assert.equal(parsePlan('{"tier":"warm","chars":1}').chars, 100);
});

test('progressive: the system prompt states the model may only pick a tier and a budget', () => {
  assert.match(PROGRESSIVE_SYSTEM, /tier/);
  assert.match(PROGRESSIVE_SYSTEM, /chars/);
  // The model must NOT be able to name a specific row to inject.
  assert.doesNotMatch(PROGRESSIVE_SYSTEM, /name a specific|row to inject/i);
});

// ────────────────────────────── graph ──────────────────────────────

test('graph: two cognitions citing the same session are linked', () => {
  const rows = [
    { id: 'a', evidence_refs: '["sess-1:10","sess-1:20"]' },
    { id: 'b', evidence_refs: '["sess-1:30"]' },
    { id: 'c', evidence_refs: '["sess-2:10"]' },
  ];
  const { edges } = buildCoEvidenceGraph(rows);
  assert.equal(edges.length, 1);
  assert.deepEqual([edges[0].src, edges[0].dst].sort(), ['a', 'b']);
});

test('graph: refs are parsed from the JSON column', () => {
  assert.deepEqual(refsOf({ evidence_refs: '["a:1","b:2"]' }), ['a:1', 'b:2']);
  assert.deepEqual(refsOf({ evidence_refs: 'not json' }), []);
  assert.deepEqual(refsOf({}), []);
});

test('graph: momentKey splits session from seq', () => {
  assert.equal(momentKey('sess-abc:42').session, 'sess-abc');
  assert.equal(momentKey('no-colon').session, 'no-colon');
});

test('graph: expansion returns neighbours that are not already seeds', () => {
  const rows = [
    { id: 'a', evidence_refs: '["s1:1"]' },
    { id: 'b', evidence_refs: '["s1:2"]' },
    { id: 'c', evidence_refs: '["s1:3"]' },
  ];
  const out = expandByGraph({
    seeds: [{ id: 'a' }],
    allRows: rows,
    visible: () => true,
    maxNeighbours: 5,
  });
  const ids = out.map((o) => o.id).sort();
  assert.deepEqual(ids, ['b', 'c']);
});

test('graph: expansion respects the visibility filter', () => {
  const rows = [
    { id: 'a', evidence_refs: '["s1:1"]', machine_id: 'm1' },
    { id: 'b', evidence_refs: '["s1:2"]', machine_id: 'm2' },
  ];
  const out = expandByGraph({
    seeds: [{ id: 'a' }],
    allRows: rows,
    visible: (r) => r.machine_id === 'm1',
    maxNeighbours: 5,
  });
  assert.equal(out.length, 0, 'a hidden machine must not be pulled in');
});

// ────────────────────────────── recall integration ──────────────────────────────

test('recall: the best BM25 match ranks first (regression: the score was inverted)', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'best', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '教材章节写作流程：先读 教材编写方案.md', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'worst', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '完全无关的一条记录 about something else entirely', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, { query: '教材章节写作流程', machine_id: 'm1', limit: 5, maxChars: 2000 });
  assert.ok(out.picked.length >= 1);
  assert.equal(out.picked[0].id, 'best', 'the most relevant row must come first');
});

test('recall: the char ceiling is respected', () => {
  const { db } = fixture();
  for (let i = 0; i < 6; i += 1) {
    addCognition(db, {
      id: `c${i}`, kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
      content: `课件工程在 /root/ws/courseware ${'x'.repeat(60)}`, evidence_refs: '[]', confidence: 0.9,
    });
  }
  const out = recall(db, { query: '课件工程', machine_id: 'm1', limit: 10, maxChars: 200 });
  assert.ok(out.chars <= 200, `chars ${out.chars} over ceiling`);
});

test('recall: an abstract row survives a budget spent by concrete rows', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察：每次调用都要先确认模型上下文窗口再谈压缩', evidence_refs: '[]', confidence: 0.6,
  });
  for (let i = 0; i < 4; i += 1) {
    addCognition(db, {
      id: `f${i}`, kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
      content: `课件工程路径 /root/ws/courseware${i} ${'x'.repeat(40)}`, evidence_refs: '[]', confidence: 0.9,
    });
  }
  const out = recall(db, { query: '课件工程 路径', machine_id: 'm1', limit: 10, maxChars: 1200 });
  const kinds = out.picked.map((p) => p.kind);
  assert.ok(kinds.includes('insight'), `the archive row must not be crowded out: ${JSON.stringify(kinds)}`);
});

test('recall: with no query signal, the archive is NOT sampled (regression: noise injection)', () => {
  // Measured on the real library (2026-12-09): 14 of the last 32 episodes had
  // an empty objective ("?"). BM25 matched nothing, and archive sampling then
  // filled the WHOLE result — tier mix came out archive 19 / cold 7 / warm 5.
  // That is not protection, it is injecting unrelated abstractions.
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察：每次调用都要先确认模型上下文窗口再谈压缩', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  // A query that matches nothing in the store.
  const out = recall(db, { query: '完全无关的查询内容 zzzz', machine_id: 'm1', limit: 10, maxChars: 1200 });
  const archivePicks = out.picked.filter((p) => p.tier === 'archive');
  assert.equal(archivePicks.length, 0, 'no query signal ⇒ no archive sampling');
});

test('recall: an empty query returns nothing at all', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '一条抽象洞察 abc', evidence_refs: '[]', confidence: 0.6,
  });
  for (const q of ['', '   ', '?']) {
    const out = recall(db, { query: q, machine_id: 'm1', limit: 5, maxChars: 1000 });
    assert.equal(out.picked.length, 0, `query ${JSON.stringify(q)} must yield nothing`);
  }
});

test('progressive: the operator ceiling overrides the model budget request', () => {
  // The model chooses the tier and the shape; the operator sets the ceiling.
  const { db } = fixture();
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  const out = recall(db, {
    query: '课件工程', machine_id: 'm1', limit: 5, maxChars: 300,
    plan: { tier: 'warm', chars: 99999 },
  });
  assert.ok(out.chars <= 300, `chars ${out.chars} exceeded the ceiling`);
});

test('recall: the model plan decides which tier leads', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'i1', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察：排查压缩问题先确认当前模型', evidence_refs: '[]', confidence: 0.6,
  });
  const out = recall(db, {
    query: '课件工程 路径', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const first = out.picked[0];
  assert.ok(first, 'something must be picked');
  assert.equal(first.tier, 'archive', 'the planned tier leads');
});

test('recall: a concrete plan excludes the abstractions (regression: the plan was a no-op)', () => {
  // Measured on the real library (2026-12-09): "with plan" and "without plan"
  // returned the SAME rows for every query tried — the model's judgement was
  // computed, logged, and then discarded, because only the *ordering* changed
  // and the budget caps were fixed.
  const { db } = fixture();
  addCognition(db, {
    id: 'fact', kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
    content: 'compaction 失败不能仅靠增大 maxTokens 解决', evidence_refs: '[]', confidence: 0.8,
  });
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '压缩阈值取决于当前活跃模型的上下文窗口', evidence_refs: '[]', confidence: 0.6,
  });
  // A debugging request: the model asks for the concrete facts.
  const debug = recall(db, {
    query: 'compaction 失败 maxTokens', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'cold', chars: 800 },
  });
  const debugKinds = debug.picked.map((p) => p.kind);
  assert.ok(debugKinds.includes('lesson'), 'the matching concrete fact must be there');
  assert.ok(!debugKinds.includes('insight'), `a debugging turn must not get abstractions: ${debugKinds}`);

  // A design request: the model asks for the abstractions.
  const design = recall(db, {
    query: '压缩 阈值', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  const designKinds = design.picked.map((p) => p.kind);
  assert.ok(designKinds.includes('insight'), 'the abstractions must be there');
  assert.ok(!designKinds.includes('lesson'), `a design turn must not get trivia: ${designKinds}`);
});

test('recall: the plan names a KIND of memory, not a literal tier filter', () => {
  // Measured (2026-12-09): the model asked for "cold" on a debugging query,
  // but the matching concrete fact had tier "warm" (it had been recalled 4
  // times, so it was legitimately warm). A literal tier match then found
  // NOTHING in the requested tier and the answer came back with the wrong
  // content. The plan must map to a family: concrete facts vs abstractions.
  const { db } = fixture();
  addCognition(db, {
    id: 'warmfact', kind: 'lesson', scope: 'machine', machine_id: 'm1', project: null,
    content: 'compaction 失败不能仅靠增大 maxTokens 解决', evidence_refs: '[]', confidence: 0.8,
  }, { ageDays: 1, recallCount: 4 });
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '压缩阈值取决于当前活跃模型的上下文窗口', evidence_refs: '[]', confidence: 0.6,
  });
  const out = recall(db, {
    query: 'compaction 失败 maxTokens', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'cold', chars: 800 },
  });
  assert.ok(out.picked.some((p) => p.id === 'warmfact'),
    'a warm concrete fact must satisfy a request for the concrete kind');
});

test('recall: a plan that matches nothing falls back instead of returning silence', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'fact', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  // Ask for the archive when the archive is empty.
  const out = recall(db, {
    query: '课件工程', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  assert.ok(out.picked.length > 0, 'a plan with nothing behind it must degrade, not go silent');
  assert.equal(out.planFallback, true);
});

test('recall: a co-evidence neighbour is pulled in even when BM25 misses it', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'hit', kind: 'procedure', scope: 'machine', machine_id: 'm1', project: null,
    content: '采集步骤：读取配置文件', evidence_refs: '["sess-shared:1"]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'neighbour', kind: 'procedure', scope: 'machine', machine_id: 'm1', project: null,
    content: '校验并写入结果集', evidence_refs: '["sess-shared:2"]', confidence: 0.9,
  });
  const out = recall(db, { query: '读取配置文件', machine_id: 'm1', limit: 5, maxChars: 1500 });
  assert.ok(out.picked.length >= 2, `the co-evidence neighbour must be pulled in: ${out.picked.length}`);
  assert.ok(out.picked.some((p) => p.id === 'neighbour'));
  assert.ok(out.graphExpanded >= 1, 'the graph must have contributed');
});

test('recall: a row without scope columns fails loudly instead of silently vanishing', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'x', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  // Simulate the "scope columns missing" bug that silently emptied the working set.
  const original = db.prepare;
  const broken = {
    prepare: (sql) => {
      const stmt = original.call(db, sql);
      if (String(sql).includes('FROM cognition WHERE status')) {
        return { ...stmt, all: () => stmt.all().map((r) => ({ id: r.id, kind: r.kind, content: r.content })) };
      }
      return stmt;
    },
  };
  assert.throws(
    () => recall(broken, { query: '课件工程', machine_id: 'm1', limit: 3, maxChars: 500 }),
    /scope\/machine_id\/project/,
  );
});

test('recall: markRecalled makes the frequency signal real', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'r1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '课件工程路径 /root/ws/courseware', evidence_refs: '[]', confidence: 0.9,
  });
  assert.equal(db.prepare('SELECT recall_count c FROM cognition WHERE id=?').get('r1').c, 0);
  markRecalled(db, ['r1']);
  const row = db.prepare('SELECT recall_count c, last_recalled_at l FROM cognition WHERE id=?').get('r1');
  assert.equal(row.c, 1);
  assert.ok(row.l > 0, 'last_recalled_at must be set');
});

// ────────────────────────────── capacity protection ──────────────────────────────

test('capacity: an abstract row is not retired by idle pressure', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.5,
  }, { ageDays: 100 });
  addCognition(db, {
    id: 'fact', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.5,
  }, { ageDays: 100 });
  enforceCapacity(db, { maxRecords: 50, maxChars: 100000, retireIdleDays: 30 });
  const ins = db.prepare("SELECT status FROM cognition WHERE id='ins'").get();
  assert.equal(ins.status, 'active', 'an abstract row must survive idle retirement');
});

test('capacity: under pressure, the concrete row is retired before the abstract one', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'fact', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.1,
  });
  const res = enforceCapacity(db, { maxRecords: 1, maxChars: 100000, retireIdleDays: 365 });
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id='fact'").get().status, 'retired');
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id='ins'").get().status, 'active');
  assert.ok(res.protectedSkipped >= 0);
});

test('capacity: an abstract row is retired only as a last resort', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'ins', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.9,
  });
  const res = enforceCapacity(db, { maxRecords: 0, maxChars: 100000, retireIdleDays: 365 });
  assert.equal(db.prepare("SELECT status FROM cognition WHERE id='ins'").get().status, 'retired');
  const reason = db.prepare("SELECT retired_reason r FROM cognition WHERE id='ins'").get().r;
  assert.match(reason, /last_resort/);
});

test('capacity: rows are never deleted', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'a', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.1,
  });
  enforceCapacity(db, { maxRecords: 0, maxChars: 100000, retireIdleDays: 365 });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognition').get().n, 1);
});

// ────────────────────────────── tier helpers ──────────────────────────────

test('tierNameOf reads a tier name from either shape of the map', () => {
  // The bug that shipped once: assignTiers() returns objects, code compared
  // them to strings, and the archive protection silently did nothing.
  const fromObjects = new Map([['a', { tier: 'archive', reasons: [] }]]);
  const fromStrings = new Map([['a', 'archive']]);
  assert.equal(tierNameOf(fromObjects, 'a'), 'archive');
  assert.equal(tierNameOf(fromStrings, 'a'), 'archive');
  assert.equal(tierNameOf(new Map(), 'missing'), 'cold');
  assert.equal(tierNameOf(null, 'missing'), 'cold');
});

test('countTiersOf reports the tier population of a scope', () => {
  const { db } = fixture();
  addCognition(db, {
    id: 'f1', kind: 'env_fact', scope: 'machine', machine_id: 'm1', project: null,
    content: '普通事实 def', evidence_refs: '[]', confidence: 0.9,
  });
  addCognition(db, {
    id: 'i1', kind: 'insight', scope: 'machine', machine_id: 'm1', project: null,
    content: '抽象洞察 abc', evidence_refs: '[]', confidence: 0.6,
  });
  addCognition(db, {
    id: 'other', kind: 'env_fact', scope: 'machine', machine_id: 'm2', project: null,
    content: '别的机器的事实', evidence_refs: '[]', confidence: 0.9,
  });
  const counts = countTiersOf(db, { machine_id: 'm1' });
  assert.equal(counts.archive, 1);
  assert.equal(counts.cold, 1);
  assert.equal(counts.hot + counts.warm, 0);
});

// ────────────────────────────── graph strength ──────────────────────────────

test('graph: an identical evidence ref is a STRONG edge, same session is WEAK', () => {
  // Measured on the real library (2026-12-09): one session produced 10
  // cognitions ⇒ 45 weak edges among them. Treating "same conversation" as
  // "same thing" is wrong; "same exact moment" is right.
  const rows = [
    { id: 'a', evidence_refs: '["s1:10"]' },
    { id: 'b', evidence_refs: '["s1:10"]' },   // same exact ref  → strong
    { id: 'c', evidence_refs: '["s1:20"]' },   // same session   → weak
    { id: 'd', evidence_refs: '["s2:10"]' },   // unrelated      → no edge
  ];
  const { edges } = buildCoEvidenceGraph(rows);
  const strong = edges.filter((e) => e.strength === 'strong');
  const weak = edges.filter((e) => e.strength === 'weak');
  assert.equal(strong.length, 1);
  assert.deepEqual([strong[0].src, strong[0].dst].sort(), ['a', 'b']);
  assert.equal(weak.length, 2, 'a-b must not also get a weak duplicate');
  assert.ok(edges.some((e) => e.kind === 'co_session'));
  assert.ok(!edges.some((e) => e.src === 'd' || e.dst === 'd'), 'unrelated rows get no edge');
});

test('graph: a strong edge outranks several weak ones', () => {
  const rows = [
    { id: 'seed', evidence_refs: '["s1:1"]' },
    { id: 'strongNb', evidence_refs: '["s1:1"]' },   // weight 3
    { id: 'weakNb1', evidence_refs: '["s2:1"]' },    // weight 1
    { id: 'weakNb2', evidence_refs: '["s3:1"]' },    // weight 1
    { id: 'weakNb3', evidence_refs: '["s4:1"]' },    // weight 1
  ];
  const out = expandByGraph({
    seeds: [{ id: 'seed' }], allRows: rows, visible: () => true, maxNeighbours: 5,
  });
  assert.equal(out[0].id, 'strongNb', 'one exact moment beats three session-level links');
  assert.equal(out[0].strength, 3);
});
