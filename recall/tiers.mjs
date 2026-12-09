/**
 * Memory tiering — the PROGRAM side of A1 (docs/14).
 *
 * ## Why this exists
 *
 * The store had one flat namespace: `status IN ('active','candidate')`. Every
 * active row was equally recallable, so the recall budget was spent by whatever
 * the BM25 score happened to favour — and since `env_fact` rows are the most
 * numerous (36% of the active set in the real library), the *frequently matched*
 * facts crowded out the few rows that actually generalised.
 *
 * Measured on the real library (2026-12-09): 36 active rows, of which only
 * **3** are `insight` and **0** are `methodology`/`framework`. Any budget spent
 * on raw relevance is therefore spent 90% on project trivia.
 *
 * ## The principle this module obeys
 *
 * > 程序负责记忆、组织、召回、证据和资源管理；模型负责理解、联想、抽象、判断和重构。
 *
 * Tiering is *mechanism* — it decides **where a row sits and how much of the
 * budget it may consume**, never *whether the row is true, useful, or relevant*.
 * Those stay with the model (see `recall/progressive.mjs` for the model half).
 *
 * The tier of a row is derived from signals that are **already in the schema**:
 * recall frequency, time decay, confidence, and `kind` (how abstract it is).
 * Nothing new is invented, and every tier assignment is recomputable from the
 * row — no hidden state, no drift.
 *
 * ## The four tiers
 *
 *   hot    — recently and repeatedly recalled, high confidence.
 *            Always eligible; competes on relevance like everything else.
 *   warm   — healthy but less frequently recalled.
 *   cold   — rarely recalled, ageing, or low confidence.
 *            Eligible, but must **earn** its place against a warm/hot row.
 *   archive— abstract (insight/methodology/framework) rows, plus rows the
 *            model explicitly marked as worth keeping long-term.
 *            **Protected**: they are not evicted by capacity pressure and they
 *            get their own reserved slice of the character budget.
 *
 * Archive is the important one. `enforceCapacity()` used to retire purely by
 * `confidence ASC, last_recalled_at ASC` — which means a rarely-recalled but
 * highly general `insight` is exactly what gets thrown away first. That is the
 * opposite of what you want: the concrete facts are cheap to re-derive from a
 * log, the abstraction is not.
 *
 * @module dsh-learning/recall/tiers
 */
import { ABSTRACT_KINDS } from '../learner/parse.mjs';

/** Tier names, ordered from most to least immediately available. */
export const TIERS = ['hot', 'warm', 'cold', 'archive'];

/**
 * Kinds that count as *abstract* — worth protecting from capacity pressure.
 * Kept in sync with learner/parse.mjs's ABSTRACT_KINDS so there is one source
 * of truth for "what is a generalisation".
 */
export const PROTECTED_KINDS = new Set(ABSTRACT_KINDS);

/**
 * Default thresholds. All env-overridable via config.mjs so a deployment can
 * retune without a code change.
 *
 * These are *mechanism* parameters, not judgement calls: "how many recalls
 * makes something hot" is a policy knob; "is this cognition worth keeping" is
 * not (that is the model's call, via `protected` below).
 */
export const DEFAULT_TIER_CONFIG = {
  /** A row USED at least this many times, within hotWindowDays, is hot. */
  hotUseCount: 3,
  /** "Recently" = used within this many days. */
  hotWindowDays: 7,
  /** Warm = at least this many uses ever, and not idle beyond warmIdleDays. */
  warmUseCount: 1,
  warmIdleDays: 30,
  /** Cold rows need this much extra relevance to beat a warm/hot row. */
  coldRelevancePenalty: 0.35,
  /**
   * How much of the character budget is reserved for archive rows.
   * Without a reservation, a budget spent on hot rows leaves nothing for the
   * abstractions — which is how you lose your methodology.
   *
   * 2026-12-09（审阅意见）：这个预留**只保证"能找到"，不保证"会被注入"**。
   * 抽象记忆被保护，是为了它在需要时能被找到；不是为了它经常出现在上下文里。
   * 所以预留的份额是"候选空间"，真正注入要靠模型点名要这一族。
   */
  archiveBudgetRatio: 0.35,
  /**
   * Rows the model marked `protected` are archived regardless of frequency.
   * This is the model's judgement entering the mechanism — deliberately narrow
   * and explicitly opted into.
   */
  respectModelProtected: true,
  /**
   * 2026-12-09（审阅意见）：抽象记忆**默认不注入**。
   *
   * 抽象记忆与当前任务的相关性无法用词面相似度证明——"这个回合需要一条
   * 关于系统工程的方法论吗"这个问题，只能由模型回答。
   * 所以：抽象记忆进**候选集**（扩大搜索范围），但只有在
   *   - 模型点名要 archive 这一族，或
   *   - 该行被模型显式标记为与当前任务相关
   * 时才真正进入注入内容。
   *
   * 设为 false 可以回到旧行为（抽象记忆无条件占预算）——但那是噪声注入。
   */
  archiveInjectOnlyWhenRequested: true,
  /**
   * 2026-12-09（审阅意见）：热/温的划分依据**真实活动**，不是影子召回。
   *
   * 影子召回选中 → 计数+1 → 进 hot → 后续更容易被影子选中 = 自我强化。
   * 所以默认只认 `used_count`（有证据表明被实际运用）。
   * `allowShadowForActivity` 只在**没有任何真实使用数据**时兜底——
   * 那时热/温之分本来也无从谈起。
   */
  activitySource: 'used',
  allowShadowFallback: true,
};

const DAY = 86_400_000;

/** Merge caller config over defaults; ignore unknown keys. */
export function tierConfig(overrides = {}) {
  const out = { ...DEFAULT_TIER_CONFIG };
  for (const [k, v] of Object.entries(overrides)) {
    if (k in out && v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/**
 * Is this row an ABSTRACTION (a generalisation), independent of how active it is?
 *
 * 2026-12-09（审阅意见）：抽象性是一个**独立维度**，不是活跃度的同义词。
 * 一条每天都在用的方法论既是"高级抽象"又是"高频活跃"——
 * 把两者混为一谈，就会出现"所有抽象记忆都是低频记忆"这种错误推论。
 *
 * @param {object} row
 * @returns {boolean}
 */
export function isAbstract(row) {
  return PROTECTED_KINDS.has(String(row?.kind ?? ''));
}

/**
 * The ACTIVITY of a row, from REAL usage only.
 *
 * 审阅意见的核心：影子召回选中 ≠ Agent 真的用了这条记忆。
 * 如果用影子结果算活跃度，就会形成
 *   选中 → 计数+1 → 进 hot → 更容易被选中
 * 的正反馈——检索机制在强化自己的偏好，而不是在反映真实使用。
 *
 * 所以活跃度只看 `used_count`（有证据表明被实际运用）。
 * 只有在**一条真实使用数据都没有**时，才退回影子计数兜底
 * （那时热/温之分本来也无从谈起）。
 *
 * @param {object} row
 * @param {object} cfg
 * @param {number} [now]
 * @returns {{count:number, lastTouch:number, source:'used'|'injected'|'shadow'}}
 */
export function activityOf(row, cfg = DEFAULT_TIER_CONFIG, now = Date.now()) {
  const c = tierConfig(cfg);
  const used = Number(row?.used_count ?? 0);
  const injected = Number(row?.injected_count ?? 0);
  const shadow = Number(row?.shadow_selected_count ?? 0);

  // 1. Real usage wins — this is the only unambiguous evidence.
  if (used > 0) {
    return {
      count: used,
      lastTouch: Number(row?.last_used_at ?? row?.last_injected_at ?? row?.updated_at ?? now),
      source: 'used',
    };
  }

  // 2. Actually injected into a model's context: real activity, weaker evidence
  //    than "it was used" (the agent may have ignored it).
  if (injected > 0) {
    return {
      count: injected,
      lastTouch: Number(row?.last_injected_at ?? row?.updated_at ?? now),
      source: 'injected',
    };
  }

  // 3. Only shadow data exists.
  //
  // ⚠️ 2026-12-09（审阅意见）：影子计数**不能**直接当活跃度。
  // 用它算 ⇒ 选中→计数+1→更热→更容易被选中 ⇒ 检索机制在强化自己的偏好。
  //
  // 所以影子计数**只用来判断"这一行不是死的"**（它至少被检索系统注意到过），
  // 但**永远达不到 hot/warm 的门槛**——门槛只由真实使用/注入跨过。
  // 这样既不浪费"这行确实有点用"的信息，又不让影子计数自我强化。
  if (!c.allowShadowFallback) {
    return { count: 0, lastTouch: Number(row?.updated_at ?? now), source: 'used' };
  }
  return {
    count: 0,
    shadowCount: shadow || Number(row?.recall_count ?? 0),
    lastTouch: Number(row?.last_recalled_at ?? row?.updated_at ?? now),
    source: 'shadow',
  };
}

/**
 * Compute the tier of one row.
 *
 * All inputs come from the `cognition` table (plus optional `protected` flag),
 * so the function is pure and the tier can be recomputed at any time — there is
 * no separate "tier column" that can drift out of sync with the row it labels.
 *
 * @param {object} row - a cognition row (needs id, kind, confidence,
 *                        used_count, injected_count, shadow_selected_count,
 *                        last_used_at, updated_at, created_at)
 * @param {object} [cfg] - tier config
 * @param {number} [now] - epoch ms, injectable for tests
 * @param {boolean} [modelProtected] - the model explicitly asked to keep this
 * @returns {{tier:string, reasons:string[], abstract:boolean, activity:{count:number,source:string}}}
 */
export function tierOf(row, cfg = DEFAULT_TIER_CONFIG, now = Date.now(), modelProtected = false) {
  const c = tierConfig(cfg);
  const reasons = [];

  const kind = String(row?.kind ?? '');
  const abstract = isAbstract(row);
  const confidence = Number(row?.confidence ?? 0);
  const act = activityOf(row, c, now);
  const activityCount = act.count;
  const lastTouch = act.lastTouch;
  const idleDays = Math.max(0, (now - lastTouch) / DAY);

  // 1. Model protection wins over everything. The model has seen the content
  //    and decided it matters; frequency is a proxy, and the model is not.
  if (c.respectModelProtected && modelProtected) {
    return { tier: 'archive', reasons: ['model_protected'], abstract, activity: act };
  }

  // 2. Abstract kinds are archived — they are the rows that are expensive to
  //    re-derive and cheap to keep.
  //
  //    ⚠️ "archived" here means **protected**, not **low-activity**. The
  //    abstraction/activity split (2026-12-09, review) means an abstract row
  //    can be BOTH highly abstract AND highly active. The tier label here is
  //    "abstract ⇒ protected from capacity pressure"; the activity tier is
  //    carried separately in `activity`.
  if (abstract) {
    reasons.push(`abstract_kind:${kind}`);
    return { tier: 'archive', reasons, abstract, activity: act };
  }

  // 3. Real activity + recency decide hot / warm / cold.
  const recentlyActive = idleDays <= c.hotWindowDays;
  if (activityCount >= c.hotUseCount && recentlyActive) {
    reasons.push(`hot:uses=${activityCount}`, `source=${act.source}`, `idle=${idleDays.toFixed(1)}d`);
    return { tier: 'hot', reasons, abstract, activity: act };
  }
  if (activityCount >= c.warmUseCount && idleDays <= c.warmIdleDays) {
    reasons.push(`warm:uses=${activityCount}`, `source=${act.source}`, `idle=${idleDays.toFixed(1)}d`);
    return { tier: 'warm', reasons, abstract, activity: act };
  }
  reasons.push(`cold:uses=${activityCount}`, `source=${act.source}`, `idle=${idleDays.toFixed(1)}d`, `conf=${confidence.toFixed(2)}`);
  return { tier: 'cold', reasons, abstract, activity: act };
}

/**
 * Bulk-assign tiers for a set of rows.
 * @param {Array} rows
 * @param {object} [cfg]
 * @param {number} [now]
 * @param {Set<string>} [modelProtectedIds] - ids the model marked to keep
 * @returns {Map<string,{tier:string,reasons:string[]}>}
 */
export function assignTiers(rows, cfg = DEFAULT_TIER_CONFIG, now = Date.now(), modelProtectedIds = new Set()) {
  const out = new Map();
  for (const row of rows) {
    out.set(row.id, tierOf(row, cfg, now, modelProtectedIds.has(row.id)));
  }
  return out;
}

/**
 * Count how many rows each tier holds in a scope.
 *
 * The model needs this to pick a tier that is worth asking for — asking for
 * "archive" when the archive is empty wastes a turn on nothing.
 *
 * @param {object} db
 * @param {object} opts - {machine_id, project}
 * @param {object} [cfg]
 * @param {number} [now]
 * @returns {{hot:number,warm:number,cold:number,archive:number}}
 */
export function countTiersOf(db, { machine_id = null, project = null } = {}, cfg = DEFAULT_TIER_CONFIG, now = Date.now()) {
  const rows = db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
            confidence, last_recalled_at, recall_count, created_at, updated_at,
            shadow_selected_count, injected_count, used_count, effective_count,
            last_injected_at, last_used_at
       FROM cognition WHERE status = 'active'`,
  ).all();
  const visible = rows.filter((r) => {
    if (r.scope === 'user') return true;
    if (r.scope === 'machine') return r.machine_id === machine_id;
    if (r.scope === 'project') {
      return r.machine_id === machine_id && (r.project === project || r.project === '*');
    }
    return false;
  });
  const tiers = assignTiers(visible, cfg, now);
  const out = { hot: 0, warm: 0, cold: 0, archive: 0 };
  for (const v of tiers.values()) out[v.tier] = (out[v.tier] ?? 0) + 1;
  return out;
}

/**
 * Read a tier NAME out of a tier map.
 *
 * The map produced by `assignTiers` holds `{tier, reasons}` objects, but code
 * that only wants the name must not compare the object to a string. That bug
 * shipped once already: `tierById.get(id) === 'archive'` was always false, so
 * the archive tier was never populated and the whole protection mechanism
 * silently did nothing. Hence this helper and its use everywhere.
 *
 * @param {Map<string,string|{tier:string}>} tierById
 * @param {string} id
 * @param {string} [fallback]
 * @returns {string}
 */
export function tierNameOf(tierById, id, fallback = 'cold') {
  const v = tierById?.get?.(id);
  if (typeof v === 'string') return v;
  if (v && typeof v.tier === 'string') return v.tier;
  return fallback;
}

/**
 * Apply a relevance penalty to rows whose tier makes them harder to earn a slot.
 *
 * This is *not* a relevance judgement — the relevance score is untouched. It is
 * a budget-allocation rule: a cold row needs to be clearly more relevant to
 * displace a warm one. The penalty is bounded (0..1) and configurable.
 *
 * @param {Array} rows - rows with a `score` field
 * @param {Map<string,string|{tier:string}>} tierById - tier name, or the
 *        object returned by `assignTiers` (both are accepted)
 * @param {object} [cfg]
 * @returns {Array} same array, with `tier` and `tierAdjusted` filled in
 */
export function applyTierWeights(rows, tierById, cfg = DEFAULT_TIER_CONFIG) {
  const c = tierConfig(cfg);
  const nameOf = (v) => (typeof v === 'string' ? v : v?.tier ?? 'cold');
  return rows.map((r) => {
    const tier = nameOf(tierById.get(r.id)) ?? 'cold';
    const penalty = tier === 'cold' ? c.coldRelevancePenalty : 0;
    const base = Number(r.score ?? 0);
    return {
      ...r,
      tier,
      tierPenalty: penalty,
      // score is 0..1-ish; keep it in range so downstream budget math is stable.
      tierAdjusted: Math.max(0, base * (1 - penalty)),
    };
  });
}

/**
 * Split a ranked list into per-tier groups, preserving the given order.
 * @param {Array} rows
 * @returns {{hot:Array,warm:Array,cold:Array,archive:Array}}
 */
export function groupByTier(rows) {
  const out = { hot: [], warm: [], cold: [], archive: [] };
  for (const r of rows) {
    const t = out[r.tier] ? r.tier : 'cold';
    out[t].push(r);
  }
  return out;
}

/**
 * Decide how the character budget is split across tiers.
 *
 * The archive reservation exists so that a budget spent on hot rows cannot
 * starve the abstractions. It is a floor, not a ceiling: archive rows may use
 * more than their share if nothing else qualifies.
 *
 * @param {number} maxChars
 * @param {object} [cfg]
 * @returns {{hot:number,warm:number,cold:number,archive:number}}
 */
export function tierBudgets(maxChars, cfg = DEFAULT_TIER_CONFIG) {
  const c = tierConfig(cfg);
  const archive = Math.round(maxChars * c.archiveBudgetRatio);
  const rest = maxChars - archive;
  return {
    archive,
    hot: Math.round(rest * 0.5),
    warm: Math.round(rest * 0.3),
    cold: Math.round(rest * 0.2),
  };
}
