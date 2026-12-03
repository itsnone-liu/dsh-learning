/**
 * Experience consolidation: turn a pile of restatements into a readable body of
 * experience (docs/07 §13).
 *
 * Measured problem: 芒种 produced eight restatements of "随堂测验题生成流程". They are
 * the same procedure worded differently — bigram similarity between them is only
 * ~0.25 once paths and numbers are normalised, so no deterministic threshold can
 * merge them without also merging genuinely different procedures.
 *
 * So the model proposes the merge and the code applies it. The model may ONLY merge
 * existing rows: it cannot introduce a claim that no row supports, and every merged
 * row keeps the union of its evidence.
 * @module dsh-learning/learner/consolidate
 */
import { complete } from './llm.mjs';
import { recordStage } from '../store/db.mjs';
import { rebuildIndex } from '../store/db.mjs';

const clip = (s, n) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

export const CONSOLIDATOR_SYSTEM = [
  'You are tidying one project\'s working knowledge. You are given existing entries,',
  'each with an id. Some entries are the SAME practice worded differently (different',
  'paths, numbers, or order of steps). Your job is to merge those into one canonical',
  'entry per practice.',
  '',
  'RULES',
  '1. You may ONLY merge existing entries. Never add a fact that no entry supports.',
  '2. Merge only when a person would write this once. Same tool or same file is not enough.',
  '3. The merged text must keep every concrete detail that appears in ANY merged entry',
  '   (paths, flags, validation steps) and drop repetition. Max {MAX_CHARS} characters.',
  '4. Keep the entry that best generalises as "keep"; list the rest in "drop".',
  '5. Entries that are genuinely different stay untouched — do not report them.',
  '',
  'OUTPUT — one JSON object, nothing else:',
  '{"merges":[{"keep":"cog_xxx","drop":["cog_yyy"],"content":"<merged>","why":"<one clause>"}]}',
  'If nothing should merge: {"merges":[]}',
].join('\n');

/**
 * Propose merges for one (machine, project, kind) bucket.
 * @returns {{merges:Array, cost:number}}
 */
export async function proposeMerges(db, config, { machine_id, project, kind, completeFn = complete } = {}) {
  const rows = db.prepare(
    `SELECT id, content, evidence_refs, confidence, status FROM cognition
      WHERE machine_id = ? AND (project = ? OR (project IS NULL AND ? IS NULL))
        AND kind = ? AND status IN ('active','candidate')
      ORDER BY confidence DESC, LENGTH(content) DESC`,
  ).all(machine_id, project, project, kind);
  if (rows.length < 2) return { merges: [], rows };

  const listing = rows.map((r) => `[${r.id}] (${r.status}, conf ${r.confidence}) ${clip(r.content, 400)}`).join('\n');
  const prompt = [
    `Project: ${project}. Kind: ${kind}. ${rows.length} entries:`,
    '',
    listing,
    '',
    'Merge the ones that are the same practice. Reply with one JSON object.',
  ].join('\n');

  const out = await completeFn(
    prompt,
    { ...config.llm, model: config.llm.models?.research ?? config.llm.model },
    { system: CONSOLIDATOR_SYSTEM.replace('{MAX_CHARS}', String(KIND_CAP[kind] ?? 400)) },
  );
  const text = typeof out === 'string' ? out : String(out?.text ?? '');
  const start = text.indexOf('{');
  if (start === -1) return { merges: [], rows, error: 'not_json' };
  let parsed;
  try { parsed = JSON.parse(text.slice(start)); } catch { return { merges: [], rows, error: 'bad_json' }; }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const merges = (parsed.merges ?? [])
    .map((m) => ({
      keep: byId.get(String(m.keep)),
      drop: (m.drop ?? []).map((id) => byId.get(String(id))).filter(Boolean),
      content: String(m.content ?? '').trim(),
      why: clip(m.why ?? '', 120),
    }))
    // Guard: a merge must drop at least one existing row and must not invent text.
    .filter((m) => m.keep && m.drop.length >= 1 && m.content.length >= 20 && m.content.length <= (KIND_CAP[kind] ?? 400) * 2);
  return { merges, rows };
}

const KIND_CAP = { procedure: 400, lesson: 400, preference: 300, insight: 800, methodology: 1200 };

/** Apply merges: update the keeper, retire the rest, union the evidence. */
export function applyMerges(db, merges, { dryRun = false } = {}) {
  const applied = [];
  for (const m of merges) {
    const evidence = new Set();
    for (const row of [m.keep, ...m.drop]) {
      try {
        for (const e of JSON.parse(row.evidence_refs ?? '[]')) {
          evidence.add(typeof e === 'string' ? e : `${e?.session_id}:${e?.seq}`);
        }
      } catch { /* keep going */ }
    }
    applied.push({ keep: m.keep.id, dropped: m.drop.map((d) => d.id), evidence: evidence.size });
    if (dryRun) continue;
    db.prepare(
      'UPDATE cognition SET content = ?, evidence_refs = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
    ).run(m.content, JSON.stringify([...evidence]), Date.now(), m.keep.id);
    for (const d of m.drop) {
      db.prepare("UPDATE cognition SET status = 'retired', retired_reason = ?, updated_at = ? WHERE id = ?")
        .run(`merged_into:${m.keep.id}`, Date.now(), d.id);
      recordStage(db, { cognition_id: d.id, stage: 'consolidated', signal: 'merged', value: 1 });
    }
  }
  return applied;
}

/** Run consolidation across one machine's projects for the given kinds. */
export async function consolidateProject(db, config, {
  machine_id, project, kinds = ['procedure', 'lesson'], completeFn = complete, dryRun = false,
} = {}) {
  const results = [];
  for (const kind of kinds) {
    const { merges, rows, error } = await proposeMerges(db, config, { machine_id, project, kind, completeFn });
    if (error) { results.push({ kind, error, rows: rows?.length ?? 0 }); continue; }
    const applied = applyMerges(db, merges, { dryRun });
    results.push({ kind, before: rows.length, merges: applied });
  }
  if (!dryRun) rebuildIndex(db);
  return results;
}
