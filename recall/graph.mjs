/**
 * Relation-graph assisted recall — the third A1 mechanism (docs/14).
 *
 * ## The problem it solves
 *
 * BM25 matches *words*. Two cognitions that are about the same thing but phrase
 * it differently never meet. The relation graph is the channel that carries
 * "these two are about the same thing" without relying on wording.
 *
 * ## Why the graph is empty — and what to do about it
 *
 * Measured on the real library (2026-12-09): `cognition_rel` has **0 rows**.
 * The tension detector produces 0 pairs because dsh-learning's cognitions are
 * 97 unrelated engineering facts with no "same topic, opposite sides" structure
 * (docs/13 §5.2). So a graph-driven recall would have nothing to traverse.
 *
 * Building the graph from tensions would therefore be building on sand.
 *
 * ## The signal that DOES exist
 *
 * Every cognition cites its evidence as `session_id:seq` refs. **Two
 * cognitions that cite the same episode are about the same moment** — that is
 * a real, verifiable relation, and it is already in the schema.
 *
 * Measured on the real library: 36 active rows → 55 distinct evidence refs →
 * **7 ref-groups shared by more than one cognition → 15 of 36 active rows
 * participate in at least one co-evidence group.**
 *
 * That is a genuine graph: e.g. `cog_556a7518c4dd` (章节体例) and
 * `cog_91469ebdf19b` (教材章节写作流程) are linked twice over — by a shared
 * session ref and by a shared *episode id*. A pure BM25 recall on "写教材章节"
 * would rank them independently and could pick one without the other; the
 * graph knows they belong together.
 *
 * This relation is called `co_evidence` here. It is a **retrieval relation,
 * not a truth relation**: it says "these were learned from the same moment",
 * nothing more. It is computed on demand from `evidence_refs` rather than
 * stored, so it cannot go stale and costs no migration.
 *
 * @module dsh-learning/recall/graph
 */
import { parseRef } from '../learner/refs.mjs';

/**
 * Extract evidence refs from a cognition row.
 * The column is a JSON array of "session:seq" strings.
 * @param {object} row
 * @returns {string[]}
 */
export function refsOf(row) {
  const raw = row?.evidence_refs;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * The "moment" key of an evidence ref.
 *
 * A ref looks like `session-abc:1895` or `session-abc#t3`. The session id alone
 * is too coarse (one session holds many episodes); the full ref is too fine
 * (the same episode is cited at many different seq numbers).
 *
 * ⚠️ 2026-12-09（审阅意见）：**必须复用 `learner/refs.mjs` 的 `parseRef`**，
 * 否则两种证据格式的归一化不完整。
 *
 * 库里两种格式并存（实测：`session:seq` 163 条 / `session#tN` 36 条），
 * 而 `session#tN` **本来就带 episode id**——之前 `momentKey` 只认冒号，
 * 于是所有 `#tN` 格式的 ref 都被当成"没有冒号 ⇒ session 就是整个字符串"，
 * 归一化错了。
 *
 * `parseRef` 是库里的权威解析器（它还处理了畸形格式 `session:tNN`），
 * 这里直接用它，而不是再写一份。
 *
 * @param {string} ref
 * @returns {{session:string, episode:string|null, seq:number|null, exact:string}}
 */
export function momentKey(ref) {
  const raw = String(ref ?? '').trim();
  const parsed = parseRef(raw);
  return {
    session: parsed.sessionId || raw,
    // `session#tN` carries its episode id; `session:seq` does not.
    episode: parsed.episodeId ?? null,
    seq: parsed.seq ?? null,
    // The exact-moment key: the episode id when known, else the full ref.
    // Two rows citing the same episode id are citing the same moment even if
    // one of them wrote it in the other format.
    exact: parsed.episodeId ?? raw,
  };
}

/**
 * Build the co-evidence graph over a set of cognition rows.
 *
 * Two grades of edge, because "same session" is a much weaker signal than
 * "same exact moment":
 *
 *   `co_moment` — the two rows cite the **identical** evidence ref
 *                 ("session-X:45"). They were extracted from the same
 *                 instant. **Strong.**
 *   `co_session` — the two rows cite **different** refs of the same session.
 *                 Same conversation, different moments. **Weak** — and on the
 *                 real library one session produced 10 cognitions, i.e. 45
 *                 weak edges among them. Treating that as "these are the same
 *                 thing" is wrong.
 *
 * Measured on the real library (2026-12-09): 17 exact-ref pairs vs 96
 * session-only pairs. The weak edges are useful for *discovery* but must not
 * be weighted like the strong ones.
 *
 * @param {Array} rows - cognition rows with id + evidence_refs
 * @returns {{edges:Array, neighbours:Map<string,Set<string>>}}
 *   edges: [{src, dst, shared, kind, strength}]
 */
export function buildCoEvidenceGraph(rows) {
  /** exact moment -> [cognition ids] */
  const byRef = new Map();
  /** session -> [cognition ids] */
  const bySession = new Map();
  for (const row of rows) {
    const id = String(row.id);
    for (const ref of refsOf(row)) {
      // The strong key is the NORMALISED moment (refs.mjs's parseRef), so a
      // `session#t3` ref and a `session:seq` ref that point at the same
      // episode are recognised as the same moment.
      const { exact, session } = momentKey(ref);
      if (exact) {
        if (!byRef.has(exact)) byRef.set(exact, new Set());
        byRef.get(exact).add(id);
      }
      if (!session) continue;
      if (!bySession.has(session)) bySession.set(session, new Set());
      bySession.get(session).add(id);
    }
  }

  const edges = [];
  const neighbours = new Map();
  /** pairs already linked by a strong edge — don't add a weak duplicate */
  const strongPairs = new Set();
  const addEdge = (a, b, shared, kind, strength) => {
    edges.push({ src: a, dst: b, shared, kind, strength });
    if (!neighbours.has(a)) neighbours.set(a, new Set());
    if (!neighbours.has(b)) neighbours.set(b, new Set());
    neighbours.get(a).add(b);
    neighbours.get(b).add(a);
  };

  // Strong edges first: identical evidence ref.
  for (const [ref, ids] of byRef) {
    if (ids.size < 2) continue;
    const list = [...ids].sort();
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        strongPairs.add(`${list[i]}|${list[j]}`);
        addEdge(list[i], list[j], ref, 'co_moment', 'strong');
      }
    }
  }

  // Weak edges: same session, different moment.
  for (const [session, ids] of bySession) {
    if (ids.size < 2) continue;
    const list = [...ids].sort();
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (strongPairs.has(`${list[i]}|${list[j]}`)) continue;
        addEdge(list[i], list[j], session, 'co_session', 'weak');
      }
    }
  }
  return { edges, neighbours };
}

/**
 * Expand a set of seed rows with their graph neighbours.
 *
 * Only neighbours that are *visible* (same machine/project scope) and not
 * already present are returned, and each is returned with the number of shared
 * moments so the caller can rank by strength.
 *
 * Strong edges (same exact moment) count more than weak ones (same session):
 * a strong edge is worth 3, a weak edge 1. So a neighbour linked by one
 * strong moment outranks one linked by three weak session edges — which is
 * the right order, because "same instant" really does mean "same thing".
 *
 * @param {object} opts
 * @param {Array} opts.seeds - rows already selected by relevance
 * @param {Array} opts.allRows - every visible row (used to build the graph)
 * @param {Function} opts.visible - (row) => boolean, scope filter
 * @param {number} [opts.maxNeighbours]
 * @returns {Array<{id:string, shared:number, strength:number, via:string[]}>}
 */
export function expandByGraph({ seeds, allRows, visible, maxNeighbours = 4 }) {
  const visibleRows = allRows.filter(visible);
  const { edges } = buildCoEvidenceGraph(visibleRows);

  // Adjacency with edge strength: strong = 3, weak = 1.
  const adjacency = new Map();
  for (const e of edges) {
    const w = e.strength === 'strong' ? 3 : 1;
    if (!adjacency.has(e.src)) adjacency.set(e.src, new Map());
    if (!adjacency.has(e.dst)) adjacency.set(e.dst, new Map());
    adjacency.get(e.src).set(e.dst, (adjacency.get(e.src).get(e.dst) ?? 0) + w);
    adjacency.get(e.dst).set(e.src, (adjacency.get(e.dst).get(e.src) ?? 0) + w);
  }

  const seedIds = new Set(seeds.map((r) => String(r.id)));
  const counts = new Map();

  for (const seedId of seedIds) {
    for (const [nb, w] of adjacency.get(seedId) ?? []) {
      if (seedIds.has(nb)) continue;
      const cur = counts.get(nb) ?? { id: nb, shared: 0, strength: 0, via: [] };
      cur.shared += 1;
      cur.strength += w;
      cur.via.push(seedId);
      counts.set(nb, cur);
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.strength - a.strength || b.shared - a.shared || a.id.localeCompare(b.id))
    .slice(0, maxNeighbours);
}
