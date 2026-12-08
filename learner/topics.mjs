/**
 * Topic units (docs/07 §11.4): the learning unit above a session.
 *
 * A session unit can only ever produce knowledge about ONE project, because that is
 * what a session is. Cross-project knowledge — "this method works in A and B" — needs
 * a unit whose scope is the *claim*, not the session. This module builds those units
 * deterministically:
 *
 *   1. cluster stored cognition by wording similarity (bigram Jaccard, no model, no
 *      embeddings, fully reproducible);
 *   2. for each cluster, search the OTHER projects of the same machine for episodes
 *      that look like the same thing (again deterministic);
 *   3. hand the claim(s) plus the unjudged instances to the researcher, who decides
 *      whether they really are the same method — and must cite sessions from more
 *      than one project before anything can become a methodology.
 *
 * The clustering decides *where to look*; it never decides *what is true*.
 * @module dsh-learning/learner/topics
 */
import { tokenizeBigram, jaccard } from '../lib/bigram.mjs';
import { searchEpisodes } from '../store/db.mjs';
import { complete } from './llm.mjs';
import { createHash } from 'node:crypto';

const clip = (s, n) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

/**
 * Greedy single-pass clustering over stored cognition of ONE machine.
 *
 * Same machine only: a topic that merged two machines would break the isolation
 * guarantee (knowledge learned on 芒种 must not become this machine's truth).
 * @returns {Array<{id:string, machine_id:string, members:object[], projects:string[]}>}
 */
export function clusterCognition(db, {
  machine_id, threshold = 0.42, minSize = 2,
  include = ['active', 'candidate'],
  // env_fact rows are about one project by nature (a path, a port); they can never be
  // evidence of a transferable practice, so they are excluded from topic clustering.
  kinds = ['insight', 'methodology', 'lesson', 'procedure', 'preference'],
} = {}) {
  const rows = db.prepare(
    `SELECT id, kind, scope, project, status, confidence, content, evidence_refs
       FROM cognition
      WHERE machine_id = ? AND status IN (${include.map(() => '?').join(',')})
        AND kind IN (${kinds.map(() => '?').join(',')})
      ORDER BY confidence DESC, created_at ASC`,
  ).all(machine_id, ...include, ...kinds);

  const clusters = [];
  for (const row of rows) {
    const tokens = new Set(tokenizeBigram(row.content));
    let best = null;
    let bestSim = 0;
    for (const cluster of clusters) {
      const sim = jaccard(tokens, cluster.tokens);
      // Compare against the cluster's centroid-ish member set: the best single match
      // is enough for "same topic", requiring it against the union would need a
      // labelled corpus this project does not have.
      if (sim > bestSim) { bestSim = sim; best = cluster; }
    }
    if (best && bestSim >= threshold) {
      best.members.push(row);
      best.tokens = new Set([...best.tokens, ...tokens]);
    } else {
      clusters.push({ id: `topic_${clusters.length + 1}`, members: [row], tokens });
    }
  }

  return clusters
    .filter((c) => c.members.length >= minSize || c.members.some((m) => c.members.length >= 1 && false))
    .map((c) => {
      const projects = new Set();
      for (const m of c.members) {
        let refs = [];
        try { refs = JSON.parse(m.evidence_refs ?? '[]'); } catch { refs = []; }
        const sids = [...new Set(refs.map((r) => (typeof r === 'string' ? r.split(':')[0] : r?.session_id)).filter(Boolean))];
        if (!sids.length) continue;
        const hit = db.prepare(
          `SELECT DISTINCT project FROM episode WHERE session_id IN (${sids.map(() => '?').join(',')})`,
        ).all(...sids);
        for (const h of hit) projects.add(h.project);
      }
      return {
        id: c.id,
        machine_id,
        members: c.members,
        projects: [...projects],
        tokens: c.tokens,
      };
    })
    .filter((c) => c.members.length >= minSize);
}

/**
 * Build the seed the researcher reads: the claims, where they came from, and
 * deterministic candidates from OTHER projects that may be the same method.
 */
export function buildTopicSeed(db, cluster, { instances = 6, perQuery = 4 } = {}) {
  const claims = cluster.members.map((m) => {
    let refs = [];
    try { refs = JSON.parse(m.evidence_refs ?? '[]'); } catch { refs = []; }
    const ev = refs.slice(0, 3).map((r) => (typeof r === 'string' ? r : `${r?.session_id}:${r?.seq}`)).join(', ');
    return `  [${m.id}] (${m.kind}/${m.scope}/${m.status}, conf ${m.confidence}) ${clip(m.content, 260)}\n      evidence: ${ev}`;
  });

  // Deterministic recall for instances elsewhere: take the most distinctive terms of
  // the cluster and search every other project on this machine.
  const projects = db.prepare(
    'SELECT project, COUNT(*) n FROM episode WHERE machine_id = ? GROUP BY project ORDER BY n DESC',
  ).all(cluster.machine_id).map((r) => r.project);
  const others = projects.filter((p) => !cluster.projects.includes(p));
  const terms = [...cluster.tokens].slice(0, 12).join(' ');
  const found = [];
  for (const project of others) {
    const hits = searchEpisodes(db, terms, { limit: perQuery, project });
    for (const h of hits) {
      found.push(`  [${h.episode_id}] (${project}/${h.outcome}) ${clip(h.objective, 150)} → ${clip(h.result, 100)}`);
      if (found.length >= instances) break;
    }
    if (found.length >= instances) break;
  }

  const text = [
    `TOPIC SEED ${cluster.id} (machine ${cluster.machine_id})`,
    `CLAIMS IN THIS CLUSTER (${cluster.members.length}):`,
    ...claims,
    `PROJECTS ALREADY COVERED: ${cluster.projects.join(', ') || '(none)'}`,
    // Lexical recall cannot bridge wording (or languages); naming the alternatives lets
    // the model aim its own searches instead of concluding from an empty list.
    others.length ? `OTHER PROJECTS ON THIS MACHINE (search these yourself): ${others.join(', ')}` : '',
    found.length
      ? `CANDIDATE INSTANCES FROM OTHER PROJECTS (deterministic recall, NOT yet judged):\n${found.join('\n')}`
      : 'CANDIDATE INSTANCES FROM OTHER PROJECTS: none recalled',
    '',
    'Decide whether these claims describe ONE transferable practice. If they do, you must',
    'cite sessions from more than one project in the evidence — otherwise conclude NOTHING',
    'or narrow the claim to the single project it actually came from.',
  ].join('\n');

  return {
    kind: 'topic',
    ref: `${cluster.id}@${cluster.machine_id}`,
    machine_id: cluster.machine_id,
    text,
    projects: cluster.projects,
    claims: cluster.members.map((m) => ({ id: m.id, kind: m.kind, content: m.content })),
  };
}
/**
 * Ask the MODEL which stored claims are the same practice.
 *
 * Bigram clustering cannot see that "跑完整测试再提交" and "先跑 health check 再宣布完成"
 * are the same habit — different words, same structure. That is exactly the judgement
 * the review says belongs to the model: deterministic code enumerates the claims and
 * verifies the evidence span; the model says what is the same.
 *
 * One call per machine. Groups it returns are advisory: they only become knowledge
 * through the researcher loop and the cross-project evidence gate.
 */
export async function proposeTopicGroups(db, config, { machine_id, completeFn = complete, limit = 120 } = {}) {
  const rows = db.prepare(
    `SELECT id, kind, scope, project, status, content, evidence_refs
       FROM cognition
      WHERE machine_id = ? AND status IN ('active','candidate')
        AND kind IN ('insight','methodology','lesson','procedure','preference')
      ORDER BY confidence DESC LIMIT ?`,
  ).all(machine_id, limit);
  if (rows.length < 2) return [];

  const listing = rows.map((r) => `${r.id} | ${r.kind} | ${r.project ?? '-'} | ${clip(r.content, 90)}`).join('\n');
  const prompt = [
    `You are given ${rows.length} stored claims learned from this agent's work.`,
    'Find groups of claims that describe THE SAME PRACTICE or THE SAME PROBLEM STRUCTURE,',
    'even when they were learned in different projects and worded differently.',
    '',
    'Claims (id | kind | project | claim):',
    listing,
    '',
    'Rules:',
    '1. Only group things that would be one lesson a person would write once.',
    '2. Do not group claims that are merely about the same tool or the same file.',
    '3. A group needs at least 2 claims; singletons are not reported.',
    '4. Prefer groups whose members come from DIFFERENT projects — those are the ones',
    '   worth generalising. If nothing genuinely repeats, return an empty list.',
    '',
    'Reply with ONE JSON object: {"groups":[{"ids":["cog_...","cog_..."],"practice":"<one line>"}]}',
  ].join('\n');

  let out;
  try {
    out = await completeFn(prompt, { ...(config.llm.models?.research ? { ...config.llm, model: config.llm.models.research } : config.llm) },
      { system: 'You group claims by underlying practice. Reply with one JSON object, nothing else.' });
  } catch (error) {
    // Never silently return "no groups": that is indistinguishable from "the model
    // found nothing", and it hid a missing completeFn for a full debugging round.
    throw new Error(`topic mapper call failed: ${error?.message ?? error}`);
  }
  const text = typeof out === 'string' ? out : String(out?.text ?? '');
  const start = text.indexOf('{');
  if (start === -1) return [];
  let parsed;
  try { parsed = JSON.parse(text.slice(start)); } catch { return []; }
  const byId = new Map(rows.map((r) => [r.id, r]));
  return (parsed.groups ?? [])
    .map((g) => ({
      practice: clip(g.practice ?? '', 160),
      members: (g.ids ?? []).map((id) => byId.get(String(id))).filter(Boolean),
    }))
    .filter((g) => g.members.length >= 2)
    .map((g) => ({
      // 2026-12-07 修审阅 #2：id 必须是**稳定指纹**，不是序号。
      // 旧写法 `model_topic_${i+1}` 是每次重新聚类的序号——这次第 1 组是
      // "分段生成"，下次可能是"日志规范"，冷却机制会把**不同主题**误判成
      // "研究过"（实测 model_topic_1 被研究 23 次）。
      // 指纹 = 成员 id 排序后的哈希 + 实践描述的哈希：同一组主张 → 同一 id。
      id: topicFingerprint(g),
      machine_id,
      members: g.members,
      practice: g.practice,
      projects: projectsOf(db, g.members),
      tokens: new Set(g.members.flatMap((m) => tokenizeBigram(m.content))),
    }));
}

/**
 * 主题的稳定指纹。
 *
 * 由两部分构成：
 *   - 成员 id（排序后）：同一组主张 → 同一 id，与聚类顺序无关
 *   - 实践描述的词元：成员变了但实践没变时，仍然算同一主题
 *
 * 只取前 10 位十六进制——够区分，又不会因成员微调而完全变样。
 */
export function topicFingerprint(group) {
  const ids = group.members.map((m) => m.id).sort().join('|');
  const tokens = [...new Set(tokenizeBigram(group.practice ?? ''))].sort().join('|');
  const digest = createHash('sha256').update(`${ids}#${tokens}`).digest('hex');
  return `model_topic_${digest.slice(0, 10)}`;
}

/** Projects that a set of claims' evidence actually points at. */
function projectsOf(db, members) {
  const projects = new Set();
  for (const m of members) {
    let refs = [];
    try { refs = JSON.parse(m.evidence_refs ?? '[]'); } catch { refs = []; }
    const sids = [...new Set(refs.map((r) => (typeof r === 'string' ? r.split(':')[0] : r?.session_id)).filter(Boolean))];
    if (!sids.length) continue;
    for (const h of db.prepare(
      `SELECT DISTINCT project FROM episode WHERE session_id IN (${sids.map(() => '?').join(',')})`,
    ).all(...sids)) projects.add(h.project);
  }
  return [...projects];
}
