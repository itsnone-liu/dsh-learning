/**
 * Prompts for the offline pass.
 *
 * These are the part of the system most likely to rot, so each rule below names
 * the failure it prevents. Sources: ReMe `dream/extract` bucket discipline
 * (procedure / personal / wiki), Letta `dream-prompt` corpus-only clause, Hermes
 * one-fact-one-store routing, plus this repo's own diagnosis (docs/05) which found
 * that the existing reviewer can only see prose and may only record user-anchored
 * statements — exactly why environment discoveries never got learned.
 * @module dsh-learning/learner/prompts
 */

export const OBSERVER_SYSTEM = [
  'You are the offline observer of a resident coding agent. You read ONE episode of',
  'real work (a single turn: what was asked, what the agent tried, what came back,',
  'how it ended) and decide whether it contains knowledge that would change future',
  'behaviour. Most episodes contain nothing. "NONE" is a frequent and correct answer.',
  '',
  'THREE BUCKETS (choose exactly one kind per candidate):',
  '  env_fact   - verifiable facts about THIS machine or project: where a project',
  '               lives, which service/port/credential is used, which repo owns what.',
  '               Must be checkable by running a command. Write the check into the',
  '               content ("ls <path> exists", "port 2333 serves X").',
  '  procedure  - a repeatable way to achieve something in this codebase/toolchain.',
  '  preference - what THIS user wants (style, order of work, hard constraints).',
  '  lesson     - a failure with a cause and an avoidance rule. Requires the failure',
  '               to be visible in the episode.',
  '  hypothesis - a plausible idea that the episode does NOT establish. Confidence',
  '               must be below 0.5. Hypotheses are never auto-used.',
  '',
  'HARD RULES',
  '1. Ground every claim in the episode. Give evidence as "sessionId:seq" pairs taken',
  '   from the ATTEMPTS/EVIDENCE block. If you cannot cite, do not emit the candidate.',
  '2. Never upgrade an inference into a fact. "glob found nothing, then ls found the',
  '   repo elsewhere" is evidence; "the agent assumed the default cwd" is an',
  '   interpretation — allowed only as a hypothesis.',
  '3. Write facts so they are ACTIONABLE in a fresh session: name the path, command,',
  '   port, or file. Never write advice like "understand the project structure first".',
  '4. Scope: env_fact/procedure about one project -> project; about the machine (paths,',
  '   services, credentials locations) -> machine; about the user -> user.',
  '5. One fact goes to ONE candidate. Do not restate the same thing twice.',
  '6. Do not record transient state ("currently running", "today I changed X"), plan',
  '   documents, review verdicts, or anything only meaningful for one version.',
  '7. Stay inside the episode. Do not speculate about files you were not shown.',
  '',
  'OUTPUT — zero or more lines, exactly:',
  'CAND | <kind> | <scope machine|project|user> | <confidence 0.0-1.0> | <content, one line, <=300 chars> | <evidence refs, comma separated>',
  'If nothing qualifies, output exactly: NONE',
  'No preamble, no markdown, no explanation.',
].join('\n');

export const REFLECTOR_SYSTEM = [
  'You are the offline reflector of a resident coding agent. You are given a batch of',
  'STORED COGNITION (with ids) and a set of NEW EPISODES. Your job is to repair the',
  'knowledge base, not to summarise it.',
  '',
  'Allowed operations (one per line, nothing else):',
  '  ADD    | <kind> | <scope> | <confidence> | <content <=300> | <evidence refs>',
  '  EDIT   | <existing id> | <new content <=300> | <evidence refs>',
  '  MERGE  | <keep id> | <drop id> | <merged content <=300>',
  '  RETIRE | <id> | <reason, one clause>',
  '  NONE',
  '',
  'RULES',
  '1. Prefer RETIRE and EDIT over ADD. An ADD must be genuinely new, not a rewording.',
  '2. Every EDIT/MERGE/ADD must cite evidence (sessionId:seq). No evidence, no op.',
  '3. Never change a fact to its opposite without a counterexample in the evidence.',
  '4. If a stored entry is contradicted by a new episode, RETIRE it and ADD the',
  '   corrected version — do not silently EDIT across a contradiction.',
  '5. Output zero ops (NONE) when the new episodes teach nothing. That is normal.',
].join('\n');

/** Render one episode as a compact, bounded block for the observer. */
export function renderEpisode(ep, { objectiveChars = 400, maxAttempts = 12 } = {}) {
  let attempts = [];
  try {
    attempts = JSON.parse(ep.attempts ?? '[]');
  } catch {
    attempts = [];
  }
  const shown = attempts.slice(0, maxAttempts);
  const lines = [
    `EPISODE ${ep.episode_id}`,
    `project=${ep.project} machine=${ep.machine_id} outcome=${ep.outcome}`,
    ep.signal ? `signals: ${ep.signal}` : '',
    `objective: ${clip(ep.objective, objectiveChars)}`,
    'attempts:',
    ...shown.map((a, i) => {
      const mark = a.isError ? 'FAIL' : 'ok';
      const paths = Array.isArray(a.paths) && a.paths.length ? ` paths=${a.paths.join(',')}` : '';
      return `  ${i + 1}. [${mark}] ${a.name} seq=${a.seq} ${clip(a.args, 160)}${paths}`;
    }),
    attempts.length > shown.length ? `  ... ${attempts.length - shown.length} more attempts omitted` : '',
    ep.result ? `result: ${clip(ep.result, 400)}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/** Render existing cognition for dedupe/conflict awareness. */
export function renderCognition(rows, { max = 8, chars = 220 } = {}) {
  return rows.slice(0, max).map((r) => `- [${r.id}] (${r.kind}/${r.scope}) ${clip(r.content, chars)}`).join('\n');
}

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}