#!/usr/bin/env node
/**
 * Digest: render what the agent has actually learned, as something a human can read.
 *
 * The store is a database; a human needs a report. This groups knowledge by
 * machine -> project and separates WORK EXPERIENCE (procedure / lesson / preference)
 * from ENVIRONMENT FACTS (paths, ports), because those two have different value:
 * facts go stale, experience compounds.
 *
 *   node cli/digest.mjs [--out file.md] [--min-confidence 0.6]
 */
import { writeFileSync } from 'node:fs';
import { config } from '../config.mjs';
import { openStore } from '../store/db.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const minConfidence = Number(arg('min-confidence', 0.5));
const db = openStore(config.dbPath, { readonly: true });

const rows = db.prepare(
  `SELECT id, kind, scope, machine_id, project, status, confidence, content, evidence_refs,
          revision, created_at
     FROM cognition
    WHERE status IN ('active','candidate') AND confidence >= ?
    ORDER BY kind, confidence DESC`,
).all(minConfidence);

const EXPERIENCE = ['procedure', 'lesson', 'preference'];
const KIND_LABEL = {
  procedure: '工作流程',
  lesson: '教训',
  preference: '协作偏好',
  env_fact: '环境事实',
  insight: '认知（跨会话）',
  methodology: '方法论（跨项目）',
};

const byMachine = new Map();
for (const r of rows) {
  const machine = r.machine_id ?? '(user / all machines)';
  if (!byMachine.has(machine)) byMachine.set(machine, new Map());
  const projects = byMachine.get(machine);
  const project = r.project ?? '(machine-wide)';
  if (!projects.has(project)) projects.set(project, []);
  projects.get(project).push(r);
}

const evidenceSpan = (r) => {
  let refs = [];
  try { refs = JSON.parse(r.evidence_refs ?? '[]'); } catch { refs = []; }
  const sessions = new Set(refs.map((x) => (typeof x === 'string' ? x.split(':')[0] : x?.session_id)).filter(Boolean));
  return sessions.size;
};

const lines = ['# 学到的工作经验（自动生成）', ''];
const counts = rows.reduce((a, r) => { a[r.kind] = (a[r.kind] ?? 0) + 1; return a; }, {});
const experience = rows.filter((r) => EXPERIENCE.includes(r.kind)).length;
lines.push(`共 ${rows.length} 条有效知识：**工作经验 ${experience} 条**（流程/教训/偏好）、`
  + `环境事实 ${counts.env_fact ?? 0} 条、跨会话认知 ${counts.insight ?? 0} 条、方法论 ${counts.methodology ?? 0} 条。`);
lines.push('');
lines.push(`按类型：${Object.entries(counts).map(([k, n]) => `${KIND_LABEL[k] ?? k} ${n}`).join(' · ')}`);
lines.push('');

for (const [machine, projects] of byMachine) {
  lines.push(`## ${machine}`, '');
  for (const [project, items] of projects) {
    lines.push(`### ${project}`, '');
    for (const kind of ['methodology', 'insight', ...EXPERIENCE, 'env_fact']) {
      const group = items.filter((r) => r.kind === kind);
      if (!group.length) continue;
      lines.push(`**${KIND_LABEL[kind] ?? kind}**（${group.length}）`, '');
      for (const r of group) {
        const span = evidenceSpan(r);
        const mark = r.status === 'active' ? '✅' : '🟡';
        lines.push(`- ${mark} ${r.content}`);
        lines.push(`  <sub>${r.id} · 置信 ${r.confidence} · 证据 ${span} 个会话${r.revision > 1 ? ` · 修订 ${r.revision} 次` : ''}</sub>`);
      }
      lines.push('');
    }
  }
}

const out = lines.join('\n');
const outPath = arg('out', null);
if (outPath && typeof outPath === 'string') {
  writeFileSync(outPath, out);
  console.log(JSON.stringify({ written: outPath, rows: rows.length, experience }));
} else {
  console.log(out);
}
