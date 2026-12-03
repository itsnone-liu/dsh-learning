/**
 * Observer pass: unobserved episodes -> model -> curated cognition.
 *
 * Budget discipline is enforced here, not in the prompt: a hard cap on model
 * calls per run, a hard cap on prompt characters, and a hard stop on consecutive
 * failures (a broken key must not burn 40 calls and 40 minutes).
 *
 * Every model call is isolated: one episode per call, no cross-episode context, so
 * a bad episode cannot contaminate the next and a failure loses exactly one unit
 * of work.
 * @module dsh-learning/learner/observe
 */
import { complete, LlmError } from './llm.mjs';
import { OBSERVER_SYSTEM, renderEpisode, renderCognition } from './prompts.mjs';
import { parseObserver } from './parse.mjs';
import { applyCandidate } from './curate.mjs';
import { listUnobservedEpisodes, markEpisodeObserved, recordStage, searchCognition } from '../store/db.mjs';

export async function observeEpisodes(db, config, { limit = 10, dryRun = false, completeFn = complete } = {}) {
  const episodes = listUnobservedEpisodes(db, limit);
  const stats = {
    episodes: episodes.length,
    calls: 0,
    none: 0,
    candidates: 0,
    inserted: 0,
    reinforced: 0,
    rejected: 0,
    parseRejected: 0,
    errors: [],
    stopped: null,
    dryRun,
  };
  if (episodes.length === 0) return stats;

  let consecutiveErrors = 0;
  let consecutiveEmpty = 0;
  for (const ep of episodes) {
    if (stats.calls >= config.llm.maxCallsPerRun) { stats.stopped = 'call_budget'; break; }

    // Relevant existing knowledge: keeps the model from re-asserting what we know
    // and gives it the chance to notice a contradiction.
    const related = searchCognition(db, ep.objective ?? '', {
      limit: 5, machine_id: ep.machine_id, project: ep.project,
    });

    const prompt = [
      renderEpisode(ep),
      related.length ? `\nALREADY KNOWN (do not restate; flag contradictions):\n${renderCognition(related)}` : '',
      '\nEmit CAND lines or NONE.',
    ].filter(Boolean).join('\n');

    if (prompt.length > config.llm.maxPromptChars) {
      stats.errors.push({ episode: ep.episode_id, error: 'prompt_too_large', chars: prompt.length });
      continue;
    }

    let out;
    try {
      out = await completeFn(prompt, config.llm, { system: OBSERVER_SYSTEM });
      stats.calls += 1;
      consecutiveErrors = 0;
    } catch (error) {
      const message = error instanceof LlmError ? `${error.message}${error.status ? ` (${error.status})` : ''}` : String(error?.message ?? error);
      stats.errors.push({ episode: ep.episode_id, error: message });
      consecutiveErrors += 1;
      recordStage(db, { episode_id: ep.episode_id, stage: 'extracted', signal: 'llm_error', value: 0 });
      // Two consecutive failures almost always mean an auth/quota problem; stop
      // rather than burning the remaining budget on the same error.
      if (consecutiveErrors >= 2) { stats.stopped = 'llm_unavailable'; break; }
      continue;
    }

    if (!out.text || out.text.trim() === '') {
      // An empty completion is not "nothing to learn" — it is a failed call. Leave
      // the episode unobserved so the next run retries it instead of silently
      // dropping real work from the corpus.
      stats.errors.push({
        episode: ep.episode_id,
        error: out?.reasoningChars > 0 ? 'reasoning_only_response' : 'empty_response',
      });
      consecutiveEmpty = (consecutiveEmpty ?? 0) + 1;
      recordStage(db, {
        episode_id: ep.episode_id,
        stage: 'extracted',
        signal: out?.reasoningChars > 0 ? 'reasoning_only_response' : 'empty_response',
        value: out?.reasoningChars ?? 0,
      });
      if (consecutiveEmpty >= 2) { stats.stopped = 'llm_empty_responses'; break; }
      continue;
    }
    consecutiveEmpty = 0;

    const { candidates, none, rejected } = parseObserver(out.text, {
      maxContentChars: config.cognitionMaxChars ?? 400,
    });
    stats.parseRejected += rejected.length;
    if (none) stats.none += 1;
    recordStage(db, {
      episode_id: ep.episode_id,
      stage: 'extracted',
      signal: none ? 'none' : 'candidates',
      value: candidates.length,
    });

    for (const candidate of candidates) {
      stats.candidates += 1;
      if (dryRun) continue;
      const res = applyCandidate(db, candidate, {
        machine_id: ep.machine_id,
        project: ep.project,
        episode_id: ep.episode_id,
      });
      if (res.action === 'inserted') stats.inserted += 1;
      else if (res.action === 'reinforced') stats.reinforced += 1;
      else stats.rejected += 1;
    }

    if (!dryRun) markEpisodeObserved(db, ep.episode_id);
  }
  return stats;
}