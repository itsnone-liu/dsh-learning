/**
 * The researcher loop (docs/08 §3): a model with tools, not a similarity search.
 *
 * What is deterministic here: the tool surface, the budgets, the evidence gate, the
 * trail. What is NOT deterministic: which question to ask next, which tool to use,
 * whether the finding generalises, and whether the answer is "nothing".
 *
 * Seeds are chosen by cheap salience (failures, repeats, conflicts, plus a deliberate
 * open sample of successful work) — that is the only place the system decides where
 * to look, and it decides only *where*, never *what*.
 * @module dsh-learning/learner/research
 */
import { complete, LlmError, isContentBlocked, withModel } from './llm.mjs';
import { RESEARCHER_SYSTEM, renderCognition } from './prompts.mjs';
import { parseResearch, KIND_MAX_CHARS, ORIGINS, DEFAULT_ORIGIN } from './parse.mjs';
import { applyCandidate } from './curate.mjs';
import { markLifecycle } from './lifecycle.mjs';
import { renderEpisodeCompact } from './sessionize.mjs';
import {
  searchEpisodes, searchCognition, recordTrail, getCognitionById,
  recordStage, ensureEpisodeIndex, listNotes, updateNoteStatus, listRetryableNotes,
} from '../store/db.mjs';

const clip = (s, n) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

// ───────────────────────────── seeds (salience, not triggers) ─────────────────────────────

/**
 * 把失败的 episode 按"方法指纹"分组。
 *
 * 2026-12-07：原实现在 SQL 里用 `json_extract(attempts,'$[0].digest')`——
 * **只看第 0 个 attempt**。但失败常发生在第 3、5、8 个 attempt 上
 * （先试别的，最后那个失败），于是同一方法的不同次失败被拆成不同组。
 *
 * 实测（真实库 1232 条 failed episode）：
 *   只看第 0 个 digest  →  14 组重复
 *   看任一 attempt 的 digest → 320 组重复
 *
 * 差 23 倍——这就是 `repeated_failure`（最有认知价值的种子类型）几乎不出场的原因。
 */
export function groupFailedByDigest(db, { since = 0 } = {}) {
  const groups = new Map();
  // 2026-12-08 修：只取**真失败**。
  //
  // `outcome='failed'` 里 **61% 是"过程中有 error 但最终成功"**（result 字段里
  // 存的是成功的回复，如"✅ 四件套全部部署"）——它们根本不是失败。
  // 用它们当种子，模型看到的是正常工作的回，只能 NOTHING
  // （实测最近 4 次 repeated_failure 全部 NOTHING）。
  //
  // 真失败的标志：`signal` 以 'turn_end:error' 开头（回合以错误结束）。
  for (const ep of db.prepare(
    `SELECT * FROM episode
      WHERE started_at >= ? AND outcome = 'failed' AND signal LIKE 'turn_end:error%'
      ORDER BY started_at DESC`,
  ).all(since)) {
    let attempts = [];
    try { attempts = JSON.parse(ep.attempts || '[]'); } catch { attempts = []; }
    const digests = new Set();
    for (const a of attempts) {
      if (a && typeof a === 'object' && typeof a.digest === 'string' && a.digest.length > 0) {
        digests.add(a.digest.slice(0, 40));
      }
    }
    if (digests.size === 0) continue;
    // 一个 episode 可能涉及多个指纹 —— 它对每个指纹都算一次出现
    for (const d of digests) {
      if (!groups.has(d)) groups.set(d, []);
      groups.get(d).push(ep);
    }
  }
  return groups;
}

/**
 * Pick seeds for one night.
 *
 * Mixture on purpose (review §2): two failure-driven signals and one OPEN sample of
 * ordinary work. A system that only learns from errors learns to avoid errors; the
 * review's own example (the courseware pipeline that evolved from "build everything"
 * to "pick a style, analyse, sample, adjust, batch") produced no error at all.
 */
export function selectSeeds(db, {
  n = 6, openPercent = 40, windowDays = 30, day = new Date().toISOString().slice(0, 10),
  respectHistory = true, foreignSeeds = 1, noteSeeds = 1,
} = {}) {
  const since = Date.now() - windowDays * 86_400_000;
  const seeds = [];
  const seen = new Set();
  // Reserved room for the open sample: without it, failures always fill the quota
  // first and the system never looks at work that simply went well (review §2).
  // Do not research the same seed night after night: without this, every run picks
  // the same "most recent failure" and the budget is spent re-confirming NOTHING.
  const researched = respectHistory
    ? new Set(
      db.prepare('SELECT DISTINCT seed_ref FROM research_trail WHERE at >= ?')
        .all(Date.now() - 14 * 86_400_000)
        .map((r) => r.seed_ref),
    )
    : new Set();
  const openQuota = Math.max(1, Math.round((n * openPercent) / 100));
  const failureCap = Math.max(0, n - openQuota);
  const push = (seed, cap = n) => {
    if (seeds.length >= cap || seen.has(seed.ref) || researched.has(seed.ref)) return false;
    seen.add(seed.ref);
    seeds.push(seed);
    return true;
  };

  // 1. repeated failures: the same fingerprint twice or more (the baseline metric).
  //
  // 2026-12-07 修：原查询用 `json_extract(attempts,'$[0].digest')`——**只看第 0 个
  // attempt**。但失败往往发生在第 3、5、8 个 attempt 上（先试别的，最后那个失败）。
  // 实测：按"第 0 个 digest"分组只有 14 个重复组，按"任一 attempt 的 digest"
  // 分组有 **320 个**——差 23 倍。后果是 `repeated_failure` 这个**最有认知价值**
  // 的种子类型几乎不出场，研究循环退化成只有 open_sample 与 unexplained_failure。
  //
  // 改成：把每个 failed episode 的**全部** attempt digest 展开再分组。
  const repeated = [...groupFailedByDigest(db, { since }).entries()]
    .filter(([, rows]) => rows.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 20);
  for (const [, rows] of repeated) {
    const ep = rows.sort((a, b) => b.started_at - a.started_at)[0];
    push({ kind: 'repeated_failure', ref: ep.episode_id, episode: ep, weight: rows.length }, failureCap);
  }

  // 2. unexplained failures: a turn ended badly and nothing in the store explains it.
  for (const ep of db.prepare(
    `SELECT * FROM episode WHERE started_at >= ? AND outcome = 'failed'
      ORDER BY started_at DESC LIMIT 20`,
  ).all(since)) {
    push({ kind: 'unexplained_failure', ref: ep.episode_id, episode: ep, weight: 1 }, failureCap);
  }

  // 3. OPEN sample: successful work, deterministic per day (no RNG, so a run is
  //    reproducible and two nights do not research the same session).
  const pool = db.prepare(
    `SELECT * FROM episode WHERE started_at >= ? AND outcome = 'ok'
      ORDER BY length(attempts) DESC LIMIT 200`,
  ).all(since);
  const hash = (s) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) / 4294967296;
  };
  const ranked = pool
    .map((ep) => ({ ep, k: hash(`${day}:${ep.episode_id}`) }))
    .sort((a, b) => a.k - b.k);
  // The quota is a floor, not a ceiling: if failures were scarce, ordinary work fills
  // the rest of the night rather than leaving the budget unused.
  // Project diversity quota: at least `foreignSeeds` seeds from a project that is
  // not the dominant one. The store is ~90% one project today, so without this the
  // researcher can never accumulate the cross-project evidence an insight or a
  // methodology needs — it is a materials problem, not a model problem.
  if (foreignSeeds > 0) {
    const dominant = db.prepare(
      `SELECT project, COUNT(*) n FROM episode WHERE started_at >= ? GROUP BY project ORDER BY n DESC LIMIT 1`,
    ).get(since);
    const have = seeds.filter((s) => s.episode && s.episode.project !== dominant?.project).length;
    if (have < foreignSeeds) {
      const foreign = db.prepare(
        `SELECT * FROM episode WHERE started_at >= ? AND project != ?
          ORDER BY length(attempts) DESC LIMIT 50`,
      ).all(since, dominant?.project ?? '');
      for (const ep of foreign) {
        if (seeds.filter((s) => s.episode && s.episode.project !== dominant?.project).length >= foreignSeeds) break;
        if (seen.has(ep.episode_id) || researched.has(ep.episode_id)) continue;
        // Swap out the last failure-derived seed rather than growing the batch.
        const victim = seeds.findLastIndex((s) => s.kind.includes('failure'));
        if (victim === -1) break;
        seen.delete(seeds[victim].ref);
        seeds.splice(victim, 1);
        push({ kind: 'cross_project', ref: ep.episode_id, episode: ep, weight: 1 });
      }
    }
  }

  const openTarget = Math.max(openQuota, n - seeds.length);
  let open = 0;
  for (const { ep } of ranked) {
    if (open >= openTarget) break;
    const seed = { kind: 'open_sample', ref: ep.episode_id, episode: ep, weight: 1 };
    if (push(seed)) open += 1;
  }

  // 4. 认知线索（方案 §5-2）。线索是**研究材料**，所以它天然是一种种子：
  //    它记的是"这个 Agent 在正常工作里想到了什么"，而研究循环要的正是
  //    "把这个联想查清楚"。
  //
  //    预算很小（默认 1 个/晚）：线索是**未经验证的**材料，让它占满研究预算
  //    就等于让噪声挤掉从真实失败里长出来的种子。
  //
  //    只选 pending，且跳过最近研究过的（同 research_trail 的冷却逻辑）——
  //    否则同一个线索会被反复研究，每次都 NOTHING。
  if (noteSeeds > 0) {
    // 线索的作用域与研究种子的作用域一致：研究种子来自**所有机器**的 episode，
    // 所以线索也按"库里已知的机器"取，而不是按某台机器。
    const machines = db.prepare(
      'SELECT DISTINCT machine_id FROM episode WHERE machine_id IS NOT NULL',
    ).all().map((r) => r.machine_id);
    const noteRows = listNotes(db, {
      limit: noteSeeds * 4, statuses: ['pending'], machines: machines.length ? machines : null,
    });
    const studied = respectHistory
      ? new Set(
        db.prepare('SELECT DISTINCT seed_ref FROM research_trail WHERE seed_kind = ? AND at >= ?')
          .all('note', Date.now() - 14 * 86_400_000)
          .map((r) => r.seed_ref),
      )
      : new Set();
    let taken = 0;
    for (const note of noteRows) {
      if (taken >= noteSeeds) break;
      if (studied.has(note.id)) continue;
      // 线索没有 episode；它自带 question + content 作为种子正文。
      if (push({ kind: 'note', ref: note.id, note, weight: 1 }, n + noteSeeds)) taken += 1;
    }

    // 4b. **暂缓但值得再试**的线索（用户评审 P1 第 3 条）。
    //
    // "让暂缓线索参与后续相关材料的检索，而不是按时间强制复活。
    //  出现新证据、相关问题或新的反思机会时，由模型判断是否值得继续。"
    //
    // ⇒ 这里**不按时间复活**，只按两种理由：
    //   - 暂缓原因是"没查成"（provider 故障 / 预算耗尽）⇒ 该再试
    //   - 暂缓之后**出现了新的相关经历** ⇒ 有新材料，可能查得清了
    //
    // 真正的"由模型判断是否值得继续"发生在研究循环里：
    // 它拿到线索后可以查 ep.search，若没有新材料就 NOTHING。
    const retryRows = listRetryableNotes(db, { limit: noteSeeds });
    for (const note of retryRows) {
      if (taken >= noteSeeds) break;
      if (studied.has(note.id)) continue;
      // 已经试过一次且没有新材料 ⇒ 不重复试（否则每晚空转）。
      if (!note.retry_reason.startsWith('deferred_reason:') && note.new_material === 0) continue;
      if (push({
        kind: 'note', ref: note.id, note, weight: 1, retry: true,
      }, n + noteSeeds)) taken += 1;
    }
  }
  return seeds;
}

// ───────────────────────────────── tool surface ─────────────────────────────────

/**
 * The only way the model can look at the world. Each tool returns compact text plus
 * a hit count; nothing here interprets relevance, and nothing writes.
 */
export function makeTools(db, { maxChars = 6000 } = {}) {
  // ep.search needs the derived index; building it here keeps every caller honest.
  try { ensureEpisodeIndex(db); } catch { /* readonly store: caller built it already */ }
  const budget = (text) => clip(text, maxChars);
  const tools = {
    'ep.search': (args) => {
      const limit = Math.min(Number(args.limit ?? 6), 10);
      const q = String(args.q ?? '');
      // MEASURED FAILURE (2026-12-03): two ways this silently returns nothing and the
      // researcher then concludes "nothing to learn" from starvation rather than from
      // evidence — (a) the model passes project:"" (empty string, not null), which made
      // the SQL filter project='' , and (b) it names a project that does not exist in
      // the store ("child-memory-mcp"). An empty result must never look like an answer.
      const projectArg = typeof args.project === 'string' ? args.project.trim() : '';
      const project = projectArg || null;
      let rows = searchEpisodes(db, q, { limit, project });
      let note = '';
      if (rows.length === 0 && project) {
        rows = searchEpisodes(db, q, { limit, project: null });
        note = rows.length
          ? `(project="${project}" matched nothing; the hits below are from ALL projects)`
          : `(project="${project}" matched nothing, and neither did any other project for this query)`;
      }
      const text = rows.map((r) => `[${r.episode_id}] (${r.project}/${r.outcome}) ${clip(r.objective, 200)}\n   got: ${clip(r.result, 160)}`).join('\n');
      return { hits: rows.length, text: [note, text || '(no episodes matched this query)'].filter(Boolean).join('\n') };
    },
    'ep.get': (args) => {
      const ep = db.prepare('SELECT * FROM episode WHERE episode_id = ?').get(String(args.id ?? ''));
      if (!ep) return { hits: 0, text: '(no such episode)' };
      return { hits: 1, text: budget(renderEpisodeCompact(ep)) };
    },
    'cog.search': (args) => {
      const rows = searchCognition(db, String(args.q ?? ''), { limit: 8 });
      return {
        hits: rows.length,
        text: rows.length ? renderCognition(rows, { max: 8, chars: 220 }) : '(nothing stored matches)',
      };
    },
    'cog.get': (args) => {
      const row = getCognitionById(db, String(args.id ?? ''));
      if (!row) return { hits: 0, text: '(no such cognition)' };
      return { hits: 1, text: `[${row.id}] (${row.kind}/${row.scope}, ${row.status})\n${clip(row.content, 900)}\nevidence: ${clip(row.evidence_refs, 400)}` };
    },
    'sess.digest': (args) => {
      const row = db.prepare('SELECT * FROM sessions_learned WHERE session_id = ?').get(String(args.id ?? ''));
      if (!row?.notes) return { hits: 0, text: '(no digest stored for that session)' };
      return { hits: 1, text: budget(`SESSION ${row.session_id} project=${row.project} turns=${row.episodes_learned}\n${row.notes}`) };
    },
    'pattern.repeats': (args) => {
      const days = Math.min(Number(args.days ?? 14), 90);
      const rows = db.prepare(
        `SELECT json_extract(attempts,'$[0].digest') AS d, COUNT(*) AS n
           FROM episode WHERE started_at >= ? AND attempts LIKE '%digest%'
          GROUP BY d HAVING n >= 2 ORDER BY n DESC LIMIT 10`,
      ).all(Date.now() - days * 86_400_000);
      return {
        hits: rows.length,
        text: rows.length ? rows.map((r) => `${r.n}x ${r.d}`).join('\n') : '(no repeats in window)',
      };
    },
    'stats': () => {
      const c = db.prepare('SELECT status, COUNT(*) AS n FROM cognition GROUP BY status').all();
      const k = db.prepare('SELECT kind, COUNT(*) AS n FROM cognition GROUP BY kind').all();
      return { hits: 1, text: `cognition ${JSON.stringify(c)} kinds ${JSON.stringify(k)}` };
    },
    // 2026-12-10（方案 §5-2）：认知线索是**研究材料**，不是认识。
    //
    // 它回答的是"我在正常工作里想到过什么"——那些还没被研究成一条认知的
    // 联想、矛盾感、"现有框架解释不足"的直觉。给研究循环读，是因为这些
    // 线索**指明了该往哪看**（related_refs 常常直接指向相关经历）。
    //
    // 只给 pending：已合并/已升级/已暂缓的不是新材料。
    'note.list': (args) => {
      const limit = Math.min(Number(args.limit ?? 8), 20);
      const rows = listNotes(db, { limit, statuses: ['pending'] });
      if (!rows.length) {
        return { hits: 0, text: '(no pending cognitive leads)' };
      }
      const text = rows.map((r) => [
        `[${r.id}] (${r.project ?? '?'}) ${r.question}`,
        `   thought: ${clip(r.content, 220)}`,
        r.related_refs?.length ? `   may relate to: ${r.related_refs.slice(0, 5).join(', ')}` : '',
      ].filter(Boolean).join('\n')).join('\n');
      return { hits: rows.length, text: budget(text) };
    },
  };
  return tools;
}

// ───────────────────────────────── the loop ─────────────────────────────────

function renderSeed(seed) {
  if (seed.text) return seed.text;
  const head = `SEED ${seed.kind} ${seed.ref}`;
  const ep = seed.episode;
  // 认知线索种子：它没有 episode，正文就是 question + content。
  //
  // ⚠️ 这里必须明确告诉模型"这是线索，不是结论"——否则它会拿一条未验证的
  // 联想当证据，产出一条看起来有根据、其实没有根据的认知。
  if (seed.note) {
    const rel = (seed.note.related_refs ?? []).slice(0, 6);
    return [
      head,
      `QUESTION: ${seed.note.question}`,
      `THOUGHT (an unverified lead, NOT evidence): ${seed.note.content}`,
      rel.length ? `MAY RELATE TO: ${rel.join(', ')}` : '',
      // 重试的线索要说明"上次为什么没查成"——模型才知道该不该再查一遍。
      seed.note.defer_reason
        ? `PREVIOUS ATTEMPT DEFERRED (${seed.note.defer_reason}): `
          + (seed.note.defer_reason === 'no_conclusion'
            ? 'a previous attempt found no answer. Look for NEW material first; '
              + 'if there is none, conclude NOTHING again.'
            : 'a previous attempt FAILED to run (not "no answer"). If the same '
              + 'failure repeats, say so rather than concluding NOTHING.')
        : '',
      '',
      'This lead was noticed during normal work. Nobody verified it. Treat it as a',
      'pointer to where to look — search for the real episodes behind it before',
      'you conclude anything, and conclude NOTHING if the evidence is not there.',
    ].filter(Boolean).join('\n');
  }
  if (!ep) return head;
  return `${head}\n${renderEpisodeCompact(ep, { attemptCount: 8, attemptChars: 200 })}`;
}

// 导出给测试：种子的渲染方式本身是一条契约（"线索必须被标成未验证"）。
export { renderSeed as renderSeedForTest };

/**
 * Run the research loop over one seed.
 *
 * Rounds: (plan -> tools -> plan...) then a forced conclusion. Every turn and every
 * tool result is written to research_trail, so a claim can always be traced back to
 * the questions that produced it.
 */
export async function researchSeed(db, config, seed, {
  completeFn = complete, rounds = config.researchRounds,
  callsPerSeed = config.researchCallsPerSeed, evidenceChars = config.researchEvidenceChars,
  dryRun = false,
} = {}) {
  const tools = makeTools(db, { maxChars: evidenceChars });
  const llm = withModel(config.llm, 'research');
  const stats = { seed: seed.ref, kind: seed.kind, calls: 0, toolCalls: 0, conclusion: 'none', cognition_id: null, error: null };
  const transcript = [];
  let callsUsed = 0;

  // rounds plan-turns + 1 forced conclusion. Without the forced turn every seed that
  // keeps searching ends as "budget_exhausted", which is indistinguishable from a
  // parse failure in the logs and hides the model's actual judgement.
  for (let round = 0; round <= Math.max(1, rounds); round += 1) {
    const forced = round === Math.max(1, rounds);
    const prompt = [
      renderSeed(seed),
      '',
      transcript.length ? `EVIDENCE SO FAR:\n${transcript.join('\n\n')}` : '',
      '',
      forced
        ? 'You are out of research rounds. CONCLUDE NOW from the evidence you already have:'
        : `Round ${round + 1} of ${rounds}. Ask up to 3 tool calls, or conclude.`,
      forced
        ? 'Reply with ONE JSON object: {"conclude": ...}. NOTHING is a valid, honest answer.'
        : 'Reply with ONE JSON object, nothing else.',
    ].filter(Boolean).join('\n');

    if (callsUsed >= callsPerSeed) break;
    callsUsed += 1;

    let out;
    try {
      out = await completeFn(prompt, llm, { system: RESEARCHER_SYSTEM });
    } catch (error) {
      if (isContentBlocked(error)) {
        // The provider refused the seed's text. Retrying is pointless; record it so the
        // seed is skipped for a while and the run log does not read like a real answer.
        stats.error = 'provider_blocked';
        stats.conclusion = 'provider_blocked';
        recordTrail(db, {
          seed_kind: seed.kind, seed_ref: seed.ref, round,
          conclusion: 'provider_blocked',
          note: 'input refused by provider content moderation',
        });
        break;
      }
      stats.error = error instanceof LlmError ? error.message : String(error?.message ?? error);
      stats.conclusion = 'error';
      break;
    }
    const text = typeof out === 'string' ? out : String(out?.text ?? '');
    const parsed = parseResearch(text);
    if (parsed.error) {
      stats.error = `parse:${parsed.error}`;
      // Keep the raw text: "not_json" alone tells you nothing about WHY, and a model
      // that drifts into prose under a forced conclusion is a different problem from
      // a malformed object.
      recordTrail(db, {
        seed_kind: seed.kind, seed_ref: seed.ref, round,
        conclusion: 'parse_error', note: clip(`${parsed.error} :: ${text}`, 900),
      });
      break;
    }

    if (!parsed.conclude && forced) {
      recordTrail(db, {
        seed_kind: seed.kind, seed_ref: seed.ref, round,
        conclusion: 'no_conclusion_when_forced', note: clip(text, 600),
      });
      stats.conclusion = 'no_conclusion_when_forced';
      stats.calls = callsUsed;
      return stats;
    }

    if (parsed.conclude) {
      stats.conclusion = String(parsed.conclude.type ?? 'NOTHING');
      // Apply first, record second: the trail row must carry the cognition id, or the
      // link between "what the model concluded" and "what got stored" is lost — and
      // every downstream metric (Q3/Q4) silently reads zero.
      if (!dryRun) stats.cognition_id = applyConclusion(db, seed, parsed.conclude);
      recordTrail(db, {
        seed_kind: seed.kind, seed_ref: seed.ref, round,
        question: parsed.conclude.question ?? null,
        conclusion: stats.conclusion,
        cognition_id: stats.cognition_id,
        note: clip(JSON.stringify(parsed.conclude), 1200),
      });
      stats.calls = callsUsed;
      return stats;
    }

    for (const call of parsed.calls) {
      const tool = tools[call?.tool];
      const args = call?.args ?? {};
      if (!tool) {
        recordTrail(db, { seed_kind: seed.kind, seed_ref: seed.ref, round, tool: String(call?.tool), args, hits: 0, note: 'unknown_tool' });
        continue;
      }
      const result = tool(args);
      stats.toolCalls += 1;
      recordTrail(db, {
        seed_kind: seed.kind, seed_ref: seed.ref, round, question: parsed.question,
        tool: call.tool, args, hits: result.hits, note: clip(result.text, 800),
      });
      transcript.push(`CALL ${call.tool} ${JSON.stringify(args)}\nRESULT (${result.hits} hits)\n${result.text}`);
    }
  }

  stats.calls = callsUsed;
  if (!stats.conclusion || stats.conclusion === 'none') {
    // Out of rounds: the honest answer is "nothing", recorded as such.
    recordTrail(db, { seed_kind: seed.kind, seed_ref: seed.ref, round: rounds, conclusion: 'budget_exhausted' });
    stats.conclusion = 'budget_exhausted';
  }
  return stats;
}

/** Turn a conclusion into a cognition row through the normal gate. */
export function applyConclusion(db, seed, conclusion) {
  const type = String(conclusion.type ?? 'NOTHING').toUpperCase();
  if (type === 'NOTHING') {
    recordStage(db, { episode_id: seed.ref, stage: 'research', signal: 'nothing', value: 0 });
    return null;
  }
  // ⚠️ 2026-12-10（用户评审第 6 条）：**REFINE = 修订既有认知**。
  //
  // 用户的表：
  //   「被新证据否定 → 修订或退役」
  //   「认识过时 → 标记失效」
  //
  // 原来的实现：REFINE 落到下面的一般分支 ⇒ 被当成**一条新的 insight** 存进去
  // ⇒ 结果库里同时有"旧的认识"和"新的认识"，**互相矛盾**
  //   （模型会同时看到两个说法，而旧的那条仍然是 active）。
  //
  // 现在：REFINE 明确指向一条**既有认知**，做三件事：
  //   1. 旧的那条标记 lifecycle='superseded'，并记下被谁取代；
  //   2. 新的内容**走正常闸门**存成新认知（仍是 candidate，过证据那一关）；
  //   3. 新认知记 `supersedes` = 旧的那条 ⇒ 关系可追溯。
  //
  // 模型没给 target（要修订哪一条）⇒ 退化成普通新认知，
  // 但**留下痕迹**（stage: refine_without_target）——那比"存一条矛盾的认知"好，
  // 但不算真正的修订。
  if (type === 'REFINE') {
    const target = String(conclusion.target ?? conclusion.refines ?? conclusion.supersedes ?? '').trim();
    if (target) {
      const old = db.prepare('SELECT id, status FROM cognition WHERE id=?').get(target);
      if (old) {
        const rKind = String(conclusion.kind ?? 'insight').toLowerCase();
        const rContent = String(conclusion.content ?? '').replace(/\s+/g, ' ').trim();
        if (rContent.length >= 6) {
          const maxChars = KIND_MAX_CHARS[rKind] ?? 400;
          const ep = seed.episode;
          const newCog = applyCandidate(db, {
            kind: rKind,
            scope: conclusion.scope === 'user' || conclusion.scope === 'machine'
              ? conclusion.scope
              : (seed.kind === 'topic' || seed.kind === 'note' ? 'machine' : 'project'),
            confidence: Math.max(0, Math.min(1, Number(conclusion.confidence ?? 0.6))),
            content: rContent.length > maxChars ? `${rContent.slice(0, maxChars - 1)}…` : rContent,
            evidence: Array.isArray(conclusion.evidence) ? conclusion.evidence.map(String) : [],
            origin: ORIGINS.has(conclusion.origin) ? conclusion.origin : DEFAULT_ORIGIN,
          }, {
            machine_id: ep?.machine_id ?? seed.note?.machine_id ?? seed.machine_id ?? null,
            project: ep?.project ?? conclusion.project ?? null,
            episode_id: ep?.episode_id ?? null,
          });
          if (newCog?.id) {
            // 旧的那条：标记失效（**不立即退役** —— 决策要可审计、可回滚）。
            markLifecycle(db, target, 'superseded', {
              reason: String(conclusion.reason ?? `被 ${newCog.id} 取代`),
              retire: false,
              supersededBy: newCog.id,
            });
            db.prepare('UPDATE cognition SET supersedes=? WHERE id=?').run(target, newCog.id);
            recordStage(db, {
              episode_id: ep?.episode_id ?? null,
              stage: 'research', signal: 'refine', value: 1,
              cognition_id: newCog.id,
            });
            return newCog.id;
          }
        }
      }
    }
    recordStage(db, { episode_id: seed.ref, stage: 'research', signal: 'refine_without_target', value: 0 });
  }
  const kind = String(conclusion.kind ?? (type === 'METHODOLOGY' ? 'methodology' : 'insight')).toLowerCase();
  const maxChars = KIND_MAX_CHARS[kind] ?? 400;
  const content = String(conclusion.content ?? '').replace(/\s+/g, ' ').trim();
  if (content.length < 6) return null;
  const candidate = {
    kind,
    scope: conclusion.scope === 'user' || conclusion.scope === 'machine'
      ? conclusion.scope
      // 线索种子：默认 machine 级（线索是"这个 Agent 想到的"，可以跨项目用）。
      : (seed.kind === 'topic' || seed.kind === 'note' ? 'machine' : 'project'),
    confidence: Math.max(0, Math.min(1, Number(conclusion.confidence ?? 0.6))),
    content: content.length > maxChars ? `${content.slice(0, maxChars - 1)}…` : content,
    evidence: Array.isArray(conclusion.evidence) ? conclusion.evidence.map(String) : [],
    // 第 0 步：来源维度。framework 天然是 analogy（类比重构的产物），
    // 其他 kind 默认 induction。显式标注的 origin 优先——它让召回时能区分
    // "从我们经验里长出来的"和"从别处借来的结构"。
    origin: ORIGINS.has(conclusion.origin) ? conclusion.origin
      // 2026-12-08 按审阅意见**解耦 origin 与 kind**。
      //
      // 审阅的批评（成立）："类比和归纳是认知形成的方式，方法论和框架是
      // 认知形成的结果。两者应该保持独立。"
      //
      // 原来这里把 `framework` 硬绑定到 `analogy`——等于说"框架只能来自类比"，
      // 但一个框架完全可以从归纳中长出来（反复观察后发现"这是一个类"）。
      // 反而 methodology 也可能来自类比。
      //
      // 现在：origin 由**模型自己声明**（提示词里让它选），默认才是 induction。
      : (String(conclusion.origin || '') || DEFAULT_ORIGIN),
  };
  // framework 的硬判据：必须推出一个当前体系推不出的、可检验的新问题。
  if (conclusion.new_question) candidate.new_question = String(conclusion.new_question).slice(0, 400);
  // Boundary and counterexample are part of the claim, not decoration (review §1).
  if (conclusion.boundary) candidate.boundary = String(conclusion.boundary).slice(0, 300);
  if (conclusion.counterexample) candidate.counterexample = String(conclusion.counterexample).slice(0, 300);
  const ep = seed.episode;
  const res = applyCandidate(db, candidate, {
    machine_id: ep?.machine_id ?? seed.note?.machine_id ?? seed.machine_id ?? null,
    // A topic seed is about a claim, not a project: project-scoped rows would be
    // invisible to the other project that motivated the claim, so the default scope
    // for topics is the machine (which is exactly "this agent, all its projects").
    // Same for a note seed — the lead was noticed in one project but the thought
    // may apply to another.
    project: ep?.project ?? conclusion.project ?? null,
    episode_id: ep?.episode_id ?? null,
  });
  recordStage(db, {
    episode_id: ep?.episode_id ?? null,
    stage: 'research',
    signal: `${type.toLowerCase()}:${res.action}`,
    value: candidate.confidence,
  });
  return res.id ?? null;
}

/**
 * 把一次研究的结局翻译成**暂缓原因**。
 *
 * 用户 2026-12-10 评审 P1 第 3 条：provider 故障、预算耗尽、
 * 和"真正研究后没有结论"，这三种情况应该有所区别。
 *
 * | 研究结局 | 暂缓原因 | 该不该再试 |
 * |---|---|---|
 * | `budget_exhausted` | `budget_exhausted` | 该（换个预算） |
 * | `provider_blocked` / `error` | `provider_failed` | 该（下次还会遇到） |
 * | `parse_error` / `no_conclusion_when_forced` | `provider_failed` | 该（输出没读懂） |
 * | `NOTHING` | `no_conclusion` | 也许（材料到了才能查清） |
 *
 * ⚠️ 默认落在 `no_conclusion` 是**保守**的：宁可少重试，也不把
 * "没查成"的东西当成"没价值"反复翻出来。
 */
export function deferReasonOf(res) {
  const conclusion = String(res?.conclusion ?? '');
  if (conclusion === 'budget_exhausted') return 'budget_exhausted';
  if (conclusion === 'provider_blocked' || conclusion === 'error') return 'provider_failed';
  if (conclusion === 'parse_error' || conclusion === 'no_conclusion_when_forced') {
    return 'provider_failed';
  }
  if (res?.error) return 'provider_failed';
  return 'no_conclusion';
}

/**
 * One studying session: pick seeds, research them, report.
 * Nightly calls this with a small seed count; `cli/research.mjs` can run it on demand.
 */
export async function runResearch(db, config, {
  seeds: seedCount = config.researchSeedsPerRun, completeFn = complete, dryRun = false,
  openPercent = config.researchOpenSampleRatio, day = new Date().toISOString().slice(0, 10),
  respectHistory = true, foreignSeeds = config.researchForeignSeeds,
  noteSeeds = config.researchNoteSeeds, log = () => {},
} = {}) {
  try { ensureEpisodeIndex(db); } catch { /* readonly store: skip */ }
  const seeds = selectSeeds(db, {
    n: seedCount, openPercent, day, respectHistory, foreignSeeds, noteSeeds,
  });
  const stats = {
    seeds: seeds.length, openSamples: 0, noteSeeds: 0, calls: 0, toolCalls: 0,
    conclusions: {}, errors: [], dryRun,
  };
  for (const seed of seeds) {
    if (seed.kind === 'open_sample') stats.openSamples += 1;
    if (seed.kind === 'note') stats.noteSeeds += 1;
    if (dryRun) { log({ seed: seed.ref, kind: seed.kind, dryRun: true }); continue; }
    const res = await researchSeed(db, config, seed, { completeFn });
    stats.calls += res.calls;
    stats.toolCalls += res.toolCalls;
    stats.conclusions[res.conclusion] = (stats.conclusions[res.conclusion] ?? 0) + 1;
    if (res.error) stats.errors.push({ seed: res.seed, error: res.error });
    // 2026-12-10：线索种子的**生命周期**在这里推进。
    //
    // 研究完了不等于线索有结论 —— 可能是 NOTHING（材料不足）。
    // 所以：
    //   - 研究出了认知（cognition_id 有值）⇒ 线索被吸收 ⇒ merged
    //   - 研究了但没结论 ⇒ 暂缓（deferred），不是丢弃：材料可能以后才到
    //
    // ⚠️ **暂缓的原因必须区分**（用户评审 P1 第 3 条）：
    //   "研究失败"（provider 故障 / 预算耗尽 / 解析错误）与
    //   "研究成功但没找到答案"是两件完全不同的事。
    //   混在一起 ⇒ provider 故障导致的暂缓看起来像"这条线索没价值"，
    //   于是永远不会被重试 —— 但它本来只是**没查成**。
    if (seed.kind === 'note') {
      try {
        // 重试的线索：先从 deferred 回到 pending，让它重新成为"活材料"。
        // （deferred → pending 是允许的迁移；merged/promoted 是终态。）
        if (seed.retry) {
          updateNoteStatus(db, seed.ref, 'pending');
        }
        if (res.cognition_id) {
          updateNoteStatus(db, seed.ref, 'merged', { merged_into: res.cognition_id });
        } else {
          updateNoteStatus(db, seed.ref, 'deferred', { defer_reason: deferReasonOf(res) });
        }
      } catch { /* 状态推进失败不影响研究结果 */ }
    }
    log({ seed: res.seed, kind: res.kind, conclusion: res.conclusion, cognition: res.cognition_id });
  }
  return stats;
}