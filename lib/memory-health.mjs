/**
 * Read-only health probe for the dsh-evolve memory store.
 *
 * WHY THIS EXISTS: on 2026-12-03 the store silently refused every new memory —
 * the pending queue had sat at its 50/50 cap and the confirmed set was 241% over
 * its char budget. Nothing failed loudly; `memory_remember` just returned
 * `{saved:false}` and the agent moved on. The learning job now reports this every
 * night so congestion is visible the same day it appears, instead of the day
 * someone notices knowledge stopped accumulating.
 *
 * Strictly read-only: never writes the store, never repairs it. Repair is a
 * human/agent decision (confirm, reject, prune), not a cron side effect.
 * @module dsh-learning/lib/memory-health
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const DEFAULT_STORE = join(homedir(), '.dsh', 'storages', 'evolve_memory.json');
const DEFAULT_PATCH = join(homedir(), '.dsh', 'profiles', 'feishu', 'cordis.patch.yml');

function readJSON(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The configured char budget lives in the profile patch, not in the store. */
export function readConfiguredBudget(patchPath = DEFAULT_PATCH) {
  if (!existsSync(patchPath)) return null;
  const text = readFileSync(patchPath, 'utf8');
  const m = text.match(/memoryMaxChars:\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * @param {object} opts
 * @param {string} [opts.storePath]
 * @param {number} [opts.pendingWarnAt] default 40 (cap is 50)
 * @returns {object} snapshot with a `status` of 'ok' | 'congested' | 'over_budget' | 'both' | 'unavailable'
 */
export function memoryHealth(opts = {}) {
  const storePath = opts.storePath || DEFAULT_STORE;
  const pendingWarnAt = opts.pendingWarnAt ?? 40;
  const data = readJSON(storePath);
  if (!data?.tables?.records) {
    return { status: 'unavailable', storePath };
  }
  const raw = data.tables.records;
  const rows = (Array.isArray(raw) ? raw : Object.values(raw)).filter((r) => r && typeof r === 'object');
  let pending = 0;
  let pendingChars = 0;
  let confirmedChars = 0;
  let confirmed = 0;
  // Project-scope rows with an EMPTY project field are visible from every project
  // (the store treats empty as global). On 2026-12-03 that was 244 rows / 157K
  // chars — i.e. the 10-26 project filter only actually filters 38 records.
  let projectless = 0;
  let projectlessChars = 0;
  for (const r of rows) {
    if (!r.content) continue;
    if (r.forgottenAt) continue;
    const isPending = Array.isArray(r.tags) && r.tags.includes('pending');
    if (isPending) {
      pending += 1;
      pendingChars += r.content.length;
    } else {
      confirmed += 1;
      confirmedChars += r.content.length;
      if (r.scope === 'project' && !r.project) {
        projectless += 1;
        projectlessChars += r.content.length;
      }
    }
  }
  const budget = opts.budget ?? readConfiguredBudget() ?? 0;
  const overBudget = budget > 0 && confirmedChars > budget;
  const congested = pending >= pendingWarnAt;
  const status = congested && overBudget ? 'both'
    : congested ? 'congested'
      : overBudget ? 'over_budget' : 'ok';
  return {
    status,
    storePath,
    pending,
    pendingChars,
    pendingCap: 50,
    confirmed,
    confirmedChars,
    projectless,
    projectlessChars,
    budget,
    overBy: overBudget ? confirmedChars - budget : 0,
    hint: status === 'ok'
      ? undefined
      : 'pending 满会让 memory_remember 静默返回 {saved:false}；需要人工 confirm/reject 腾位，或按 memory_budget 的候选修剪',
  };
}