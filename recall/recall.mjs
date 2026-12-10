/**
 * Recall — tiered, graph-assisted, progressively planned (A1, docs/14).
 *
 * ## What changed from the previous version
 *
 * The old recall was: BM25 → normalise → sort → take top N under a char budget.
 * Three things were missing, and each maps to one of A1's mechanisms:
 *
 *   1. **No tiering.** Every active row competed equally. On the real library
 *      36 of 36 active rows are equally recallable, of which only 3 are
 *      `insight` — so a relevance-only budget is spent almost entirely on
 *      project trivia. Now: `recall/tiers.mjs` assigns each row a tier from
 *      recall frequency, time decay, confidence and `kind`, and the budget is
 *      split per tier with a **reserved slice for archive** (the abstractions).
 *
 *   2. **No graph.** Two cognitions about the same moment but different
 *      wording never met. Now: `recall/graph.mjs` builds a co-evidence graph
 *      from `evidence_refs` (a real, verifiable relation already in the
 *      schema) and can pull in graph neighbours of the relevance hits.
 *
 *   3. **No progressive planning.** The budget was always the same shape.
 *      Now: `recall/progressive.mjs` asks the model which tier the request
 *      actually needs — a debugging turn wants cold concrete facts, a design
 *      turn wants the archive.
 *
 * ## Invariants (these are the contract, and the tests check them)
 *
 *   - The model may only choose a **tier and a budget**. It can never name a
 *     row to inject, and it can never fabricate content.
 *   - The archive tier always gets its reserved share of the budget, even if
 *     every hot row is more relevant.
 *   - Tiering never *hides* a row from being found: a cold row can still be
 *     picked if it is clearly more relevant (it pays a bounded penalty, not a
 *     veto).
 *   - Everything degrades gracefully: no provider → deterministic tier plan.
 *
 * @module dsh-learning/recall/recall
 */
import { searchCognition, scopeVisible } from '../store/db.mjs';
import {
  assignTiers, applyTierWeights, groupByTier, tierBudgets, tierConfig, tierNameOf,
  isAbstract as isAbstractRow, DEFAULT_TIER_CONFIG,
} from './tiers.mjs';
import { expandByGraph } from './graph.mjs';
import { planRecall } from './progressive.mjs';

/**
 * Legacy signature preserved: recall(db, req) -> { picked, chars, text }.
 *
 * @param {object} db
 * @param {object} req
 * @param {string} req.query
 * @param {string} [req.machine_id]
 * @param {string} [req.project]
 * @param {number} [req.limit]
 * @param {number} [req.maxChars]
 * @param {object} [req.tierConfig] - tier thresholds
 * @param {object} [req.plan] - a pre-computed plan from planRecall()
 * @param {boolean} [req.useGraph] - enable graph expansion (default true)
 * @param {number} [req.graphNeighbours]
 */
export function recall(db, req) {
  const {
    query, machine_id = null, project = null,
    limit = 3, maxChars = 1000,
    tierConfig: tc = {},
    plan = null,
    useGraph = true,
    graphNeighbours = 2,
  } = req;

  if (!query || !String(query).trim()) {
    return { picked: [], chars: 0, text: '', plan: plan ?? null, tiers: {} };
  }

  const cfg = tierConfig(tc || DEFAULT_TIER_CONFIG);

  // Relevance hits — widened so the tier mix can actually be chosen below.
  const hits = searchCognition(db, query, { limit: Math.max(limit * 6, 20), machine_id, project });

  const visible = (r) => scopeVisible(r, { machine_id, project });

  // Tier assignment over the visible working set (not just the hits) — a row
  // that is cold may still be pulled in by the graph, so it needs a tier too.
  //
  // The scope columns MUST be selected: scopeVisible() reads machine_id /
  // project / scope, and a row without them is invisible — which silently
  // empties the working set (and with it the graph and every tier).
  const workingSet = db.prepare(
    `SELECT id, kind, scope, machine_id, project, content, evidence_refs, status,
            confidence, last_recalled_at, recall_count, created_at, updated_at,
            shadow_selected_count, injected_count, used_count, effective_count,
            last_injected_at, last_used_at
       FROM cognition WHERE status = 'active'`,
  ).all();

  // Guard: scopeVisible() is fail-closed — a row without scope/machine_id/
  // project is invisible. If a caller ever passes a row shape that lacks them,
  // the working set silently becomes empty and the whole tier/graph layer
  // disappears without a word. Fail loudly instead.
  if (workingSet.length && !workingSet[0].scope && !workingSet[0].machine_id && !workingSet[0].project) {
    throw new Error('recall: working set rows lack scope/machine_id/project — '
      + 'scopeVisible() would silently hide every row');
  }

  const visibleWorkingSet = workingSet.filter(visible);

  const tierById = assignTiers(visibleWorkingSet, cfg);

  // Score the relevance hits, then apply the tier penalty (a cold row must be
  // clearly more relevant to displace a warm one — but it is not vetoed).
  //
  // 2026-12-09 修一个**先存在的排序反转**（Phase 1 起就有）：
  //   原式 (1 / (1 + |bm25|)) —— bm25 越小越匹配，所以这个式子让**最差**的
  //   匹配得分**最高**。实测（真实库）：
  //     最匹配的 教材章节写作流程  bm25 -22.8 → score 0.037
  //     最不匹配的 初稿退化      bm25  -3.0 → score 0.242
  //   ⇒ 召回一直在挑**最不相关**的那条。
  //
  // 修法：按"bm25 越负越匹配"归一化 —— 取所有命中的 bm25 区间做线性映射，
  // 最好的匹配 → 1.0，最差的 → 0.0，再用置信度微调（0.5~1.0 倍）。
  //
  // 注意方向：bm25 **越负越匹配**，所以 bm25Min 是最好的那条。
  // relevance = (bm25Max - raw) / (bm25Max - bm25Min) ⇒ 最好的一条 → 1.0。
  const bm25s = hits.map((h) => Number(h.score ?? 0));
  const bm25Min = bm25s.length ? Math.min(...bm25s) : 0;
  const bm25Max = bm25s.length ? Math.max(...bm25s) : 0;
  const bm25Span = bm25Max - bm25Min;

  const scored = applyTierWeights(
    hits.map((h) => {
      const raw = Number(h.score ?? 0);
      // 归一化到 0..1（越大越相关）。单个命中时给满分。
      const relevance = bm25Span === 0 ? 1 : (bm25Max - raw) / bm25Span;
      const conf = 0.5 + (h.confidence ?? 0.5) * 0.5;
      return { ...h, bm25: raw, relevance, score: relevance * conf };
    }),
    tierById,
    cfg,
  );
  scored.sort((a, b) => b.tierAdjusted - a.tierAdjusted);

  // Graph expansion: pull in co-evidence neighbours of the strongest hits.
  let expanded = [];
  if (useGraph && scored.length) {
    const seeds = scored.slice(0, Math.max(2, limit));
    const byId = new Map(visibleWorkingSet.map((r) => [r.id, r]));
    expanded = expandByGraph({
      seeds,
      allRows: visibleWorkingSet,
      visible,
      maxNeighbours: graphNeighbours,
    })
      .map((e) => {
        const row = byId.get(e.id);
        if (!row) return null;
        const tier = tierNameOf(tierById, e.id);
        // A graph edge is a weaker signal than a direct relevance match, so it
        // starts below the matched rows but above an unrelated cold row.
        //
        // `strength` weights the edge: a shared *exact moment* (weight 3) is
        // worth more than three shared sessions (weight 1 each) — "same
        // instant" really does mean "same thing", "same conversation" does not.
        const graphScore = 0.25 * Math.min(1, (e.strength ?? e.shared) / 3);
        return {
          ...row,
          tier,
          score: graphScore,
          tierAdjusted: graphScore,
          graphShared: e.shared,
          graphStrength: e.strength ?? e.shared,
          graphVia: e.via,
        };
      })
      .filter(Boolean);
  }

  const all = [...scored, ...expanded];

  /**
   * ABSTRACT rows that BM25 never matched — added to the CANDIDATE set only.
   *
   * A budget reservation is useless if the rows it reserves space for are not
   * even candidates. An `insight` is a generalisation — its wording rarely
   * shares tokens with the concrete question, so BM25 misses it **by
   * construction**. That is exactly why it needs to be *findable*.
   *
   * ⚠️ 2026-12-09（审阅意见）：**候选 ≠ 注入**。
   *
   * 审阅的批评：抽象记忆与当前任务的相关性**无法用词面相似度证明**。
   * "这个回合需要一条关于系统工程的方法论吗"这个问题，只有模型能回答。
   * 原实现让抽象记忆无条件占 35% 预算 ⇒ Agent 只是想查一个项目文件的位置，
   * 也会被塞进一条关于系统工程的方法论。
   *
   * ⇒ 四个机制分开（审阅给的表）：
   *   长期保留 → 抽象记忆受容量保护（curate.mjs）✓
   *   检索候选 → 抽象记忆进候选集（扩大搜索范围）✓ 本段
   *   当前注入 → **必须与当前任务相关** ⇒ 只在模型点名要 archive 这一族时注入
   *   深层探索 → 允许模型主动寻找跨领域关联（尚未做，见文档待办）
   *
   * 所以抽象行进候选集，但默认**不占注入预算**——除非模型点名要它们。
   */
  const hasQuerySignal = hits.length > 0;
  const abstractRows = visibleWorkingSet.filter((r) => isAbstractRow(r));
  const alreadyPicked = new Set(all.map((r) => r.id));
  const abstractCandidates = (hasQuerySignal ? abstractRows : [])
    .filter((r) => !alreadyPicked.has(r.id))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)
      || (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .slice(0, Math.max(1, limit))
    .map((r) => ({
      ...r,
      tier: 'archive',
      // No lexical match, so relevance is low by construction.
      relevance: 0,
      score: 0.05 * (r.confidence ?? 0.5),
      tierAdjusted: 0.05 * (r.confidence ?? 0.5),
      abstractSampled: true,
      // 审阅：抽象记忆默认**不注入**。只有模型点名要 archive 这一族时才注入。
      // 这条标记由下面的选择环节读取。
      injectAllowed: !cfg.archiveInjectOnlyWhenRequested,
    }));

  const candidates = [...all, ...abstractCandidates];
  const groups = groupByTier(candidates);

  // The plan decides which tier is the *primary* one for this request; the
  // rest still get whatever budget their tier has.
  const primary = plan?.tier ?? null;

  // ⚠️ 2026-12-09（21 例盲标评测发现的）：**计划给的字符预算必须在 recall 内部生效**。
  //
  // 之前计划只影响"哪一族优先"和"排序"，但总字符上限仍用调用方传的 maxChars。
  // 于是模型说"给我 600 字符"、系统给了 1500 ⇒ 计划被无视，
  // 召回行数暴涨、精度暴跌（实测 74 行 vs 基线 61 行，有用命中只有 5）。
  //
  // ⇒ 计划里的 chars 是**上限**：实际用的上限取 min(调用方的 maxChars, 计划的 chars)。
  const effectiveMaxChars = plan?.chars
    ? Math.min(maxChars, Math.max(100, plan.chars))
    : maxChars;
  const budgets = tierBudgets(effectiveMaxChars, cfg);

  const picked = [];
  let chars = 0;
  const tierChars = { hot: 0, warm: 0, cold: 0, archive: 0 };
  const tierCounts = {};

  const lineOf = (row) => `- [${row.kind}/${row.scope}] ${row.content}`;

  // Order tiers by priority: the planned tier first, then the rest by
  // hot > warm > cold > archive (frequency order). Archive always gets its
  // reserved slice LAST so the other tiers cannot starve it.
  const order = primary
    ? [primary, ...['hot', 'warm', 'cold', 'archive'].filter((t) => t !== primary)]
    : ['hot', 'warm', 'cold', 'archive'];

  /**
   * How much a tier may spend, given what is actually IN it.
   *
   * A fixed per-tier cap wastes budget: on the real library every row was
   * 'cold', so hot/warm/archive (1179 chars of the 1500 budget) went unused
   * and cold's 195-char cap truncated the result to a single line.
   *
   * So the cap is **redistributed**: a tier with no rows releases its share to
   * the others, proportionally. Archive keeps a hard floor **only when it has
   * rows** — an empty archive must not hold budget hostage, otherwise a store
   * with no abstractions can never spend more than its non-archive share.
   *
   * ⚠️ AND THE MODEL'S PLAN MUST ACTUALLY MOVE THE MONEY.
   *
   * Measured (2026-12-09): with the plan in place the *ordering* changed but
   * the *picks* did not — "with plan" and "without plan" returned the same
   * rows for every query tried, because the caps were fixed. The model's
   * judgement was computed, logged, and then **discarded**.
   *
   * So when the model names a tier, that tier gets a **majority share** of the
   * budget. The archive's floor is preserved (it is still protected), but the
   * plan decides how much MORE it gets, and how much the other tiers keep.
   */
  const tierHas = (t) => (groups[t]?.length ?? 0) > 0;
  const archiveHas = tierHas('archive');

  /**
   * The archive's share is **reserved up front**, not "whatever is left at the
   * end". Reserving it at the end does not work: by then the other tiers have
   * spent the whole budget, so `maxChars - chars` is 0 and the archive row is
   * silently dropped — which is the exact failure this whole mechanism exists
   * to prevent.
   */
  const archiveReserve = archiveHas ? budgets.archive : 0;
  const nonArchiveBudget = Math.max(0, effectiveMaxChars - archiveReserve);

  // The pool for the non-archive tiers: their own shares plus every empty
  // tier's share (so an empty tier never holds budget hostage).
  const emptyShare = order
    .filter((t) => t !== 'archive' && !tierHas(t))
    .reduce((sum, t) => sum + budgets[t], 0);
  const pool = nonArchiveBudget;

  const weights = order.filter((t) => t !== 'archive' && tierHas(t));
  const weightSum = weights.reduce((sum, t) => sum + budgets[t], 0) || 1;

  /**
   * The weight of a tier in the non-archive pool.
   * The planned tier gets a **3× weight** — that is how the model's judgement
   * becomes a real allocation decision instead of a logged suggestion.
   */
  const weightOf = (tier) => {
    if (tier === 'archive') return 0;
    const base = budgets[tier] / weightSum;
    if (primary === tier) return base * 3;
    // ⚠️ 2026-12-09（21 例盲标评测发现的）：**cold 不能按比例拿走空出来的份额**。
    //
    // 实测：真实库里几乎所有行都是 cold（没有真实使用计数 ⇒ hot/warm 是空的），
    // 于是"空出来的 hot+warm 份额按比例重分"全部落到 cold 头上 ⇒
    // cold 拿到几乎全部预算 ⇒ 召回行数暴涨、精度暴跌。
    //
    // 实测数字（问"dsh-learning 这个仓库放在哪个路径？"）：
    //   plain BM25：3 行
    //   A1（旧）：**8 行**（4 条路径 + 1 条 cron + 1 条 git remote + 2 条无关）
    //
    // ⇒ 冷行的份额**不参与重分**：空出来的份额优先给 hot/warm（它们是"真的
    // 被用过"的行），cold 保持自己的基础份额 + 计划的 3× 加成。
    return base;
  };

  /**
   * 空出来的份额（hot/warm 没有行时）给谁？
   *
   * 给**计划点名的族**，其次给 hot/warm。**不给 cold**——
   * 否则"库里没有热记忆"这件事本身会让 cold 拿到全部预算，
   * 而 cold 恰恰是噪声最大的一层。
   */
  const emptyGoesTo = primary && primary !== 'archive'
    ? primary
    : (tierHas('hot') ? 'hot' : (tierHas('warm') ? 'warm' : null));

  /**
   * Does a tier match what the model asked for?
   *
   * ⚠️ The plan names a **kind of memory needed**, not a literal filter on the
   * tier label. Measured (2026-12-09): the model asked for "cold" on a
   * debugging query, but the matching concrete fact had tier "warm" (it had
   * been recalled 4 times, so it was legitimately warm) — so a literal tier
   * match found **nothing** in the requested tier and the answer came back
   * with the wrong content.
   *
   * So the plan maps to a **family**:
   *   - "archive"  → the abstractions
   *   - "hot"/"warm"/"cold" → the concrete facts, whatever their frequency tier
   *
   * The distinction between hot/warm/cold is the *program's* mechanism (how
   * hard a row has to work to earn a slot). The distinction between
   * "concrete facts" and "abstractions" is the *model's* judgement (what kind
   * of memory this turn needs). Conflating them made the plan a no-op.
   *
   * ⚠️ 2026-12-09（审阅意见）：**计划是"侧重"，不是"二选一"**。
   *
   * 审阅指出："一个复杂任务往往同时需要方法论和具体知识。"
   * 原来的实现是**排他**的：模型要 archive ⇒ 具体的全不给；模型要 cold ⇒
   * 抽象的全不给。那是过度简化。
   *
   * ⇒ 现在计划表达的是**侧重**：被点名的族拿多数预算，但另一族仍然可以
   * 参与——只要它**与当前任务相关**（对具体事实是词面命中；对抽象记忆
   * 则要求模型点名，因为抽象的相关性无法用词面证明）。
   */
  const wantsAbstractions = primary === 'archive';

  /**
   * May a row of this tier be injected at all?
   *
   * 抽象记忆：**只有模型点名要 archive 这一族时才允许注入**。
   * 这就是审阅那张表的"当前注入 → 必须与当前任务相关"。
   *
   * ⚠️ "BM25 匹配上了"**不能**当作相关性证明。
   *
   * 实测（真实库）：问"compaction 失败 报错 maxTokens"时，BM25 也返回了
   * 一条 SSH 端口的 insight，它的归一化 relevance 只有 **0.069**——
   * 也就是说 BM25 只是**勉强**排进了候选，不是真的相关。
   * 如果用 `relevance > 0` 当闸门，这条 SSH 洞察就会被注入到一个
   * 排障请求里——**这正是审阅批评的那种噪声**。
   *
   * ⇒ 抽象行的注入闸门是**模型点名**，不是词面分。
   * 只有当抽象行被**图谱**明确关联（co-evidence 命中）时，
   * 才认为它与当前任务有关——那是有证据的关联，不是词面巧合。
   */
  const mayInject = (tier, row) => {
    if (tier !== 'archive') return true;
    if (!cfg.archiveInjectOnlyWhenRequested) return true;
    // A graph edge is real evidence of relatedness (same moment), unlike a
    // marginal BM25 score.
    if (row.graphShared) return true;
    // Otherwise: only the model's explicit request opens the door.
    if (!wantsAbstractions) return false;

    // ⚠️ 2026-12-09（21 例盲标评测发现的）：**模型点名 archive 也不够**。
    //
    // 审阅的原话："当前注入 → 必须与当前任务相关"。
    // 而"模型说这次要 archive"只说明**它想要抽象**，
    // 不说明**哪一条抽象**跟当前任务有关。
    //
    // 实测（问"怎么让长文档的每一章都保持体例一致？"）：
    //   stock-selector-v2 scope 里没有相关记忆，模型仍然选了 archive，
    //   于是 3 条**完全无关**的 insight（压缩阈值、SSH 端口、child-memory-mcp）
    //   被注入 —— 它们跟"章节体例"没有任何关系。
    //
    // ⇒ archive 注入需要**逐条**的相关性证据：
    //   1. 有图谱边（同刻的共现）—— 强证据
    //   2. 有**实际的词面命中**（BM25 排进了候选，不是采样进来的）—— 中等证据
    //   3. 模型点名 —— **不足以**单独构成证据
    //
    // 采样进来的抽象行（abstractSampled，零词面命中）**不注入**，
    // 除非这个 scope 里**只有它**可给（没有别的候选时，给一条相关的抽象
    // 也好过什么都不给——但那也不能是三条无关的）。
    if (row.abstractSampled) {
      const archiveRows = groups.archive ?? [];
      const withEvidence = archiveRows.filter((r) => !r.abstractSampled
        || (r.relevance ?? 0) > 0 || r.graphShared);
      // 这个 scope 里有别的抽象候选 ⇒ 采样进来的那条没有证据，不注入。
      return withEvidence.length === 0 && archiveRows.length === 1;
    }
    return (row.relevance ?? 0) > 0;
  };

  const capFor = (tier) => {
    if (tier === 'archive') {
      // The floor, plus a bonus if the model asked for the archive.
      //
      // The bonus is deliberately modest (25% of the pool, not 50%): a
      // debugging request that the model mislabels as "design" must not end up
      // with the concrete error path pushed out by abstractions.
      return budgets.archive + (primary === 'archive' ? Math.round(pool * 0.25) : 0);
    }
    if (!weights.length) return budgets[tier];
    const wSum = weights.reduce((sum, t) => sum + weightOf(t), 0) || 1;
    const share = Math.round((weightOf(tier) / wSum) * pool);
    // 空出来的份额只给一个特定的层（见 emptyGoesTo）——**不给 cold**。
    const emptyBonus = (emptyGoesTo && emptyGoesTo === tier)
      ? emptyShare
      : 0;
    return share + emptyBonus;
  };

  /**
   * ⚠️ 2026-12-10（自查发现，真实库实测）：
   *
   * **原来的 `if (picked.length >= limit) break` 让低层根本没被扫描。**
   *
   * 现象（处暑真实库，547 条 active）：
   *   目标那条（相关性 0.725，cold 层）的 `tierAdjusted` = **0.406，全场最高**，
   *   却排在选中的三条（hot 0.026 / hot 0.001 / warm 0.090）**之后**。
   *
   * 原因：选中是**按层遍历**（hot → warm → cold → archive），每层先到先得。
   *   hot/warm 在 cold 之前就把 limit 占满了 ⇒ cold 层的行**一次都没被看过**。
   *
   * ⚠️ 这与设计意图**矛盾**：
   *   `tiers.mjs` 写着 "Cold rows need this much extra relevance to beat a
   *   warm/hot row — **but it is not vetoed**"。
   *   实现里 cold **根本没有胜出的机会** —— 那是**否决**，不是"要更相关"。
   *
   * ⇒ 修法：**先扫完所有层收集候选，再统一按 tierAdjusted 排序，最后取 limit**。
   *   分层预算（每层能花多少字符）**保留** —— 它仍然决定"每层最多注入多少"，
   *   但不再决定"谁能进入竞争"。
   *
   *   具体做法：把 `limit` 的检查从"遍历时"移到"排序后"，
   *   并在每层内保留**层预算上限**（层预算满了才停这一层）。
   */
  const injected = [];

  for (const tier of order) {
    const rows = groups[tier] ?? [];
    if (!rows.length) continue;
    const cap = capFor(tier);
    let tierSpend = 0;

    for (const row of rows) {
      // 抽象记忆的注入门槛（审阅）：必须与当前任务相关。
      if (!mayInject(tier, row)) continue;
      const line = lineOf(row);
      const cost = line.length + 1;
      if (tier === 'archive') {
        // Archive may use its reservation (plus the plan's bonus) AND any
        // budget the other tiers left over.
        //
        // NOTE: must use `cap` (which carries the plan's bonus), not
        // `budgets.archive` — otherwise the plan's archive bonus is computed
        // and then ignored, and the archive would swallow the whole budget
        // (measured: the best-matching concrete fact was dropped in favour of
        // two abstractions).
        const room = cap + Math.max(0, effectiveMaxChars - chars - tierChars.archive);
        if (cost > room) continue;
        if (chars + cost > effectiveMaxChars) break;
      } else {
        // 非 archive 层：**层预算**决定这一层最多能收多少。
        //
        // ⚠️ 注意：这里**不再**用全局 limit 提前 break ——
        //   否则 hot/warm 会把名额占满，cold/archive 根本没机会被比较。
        //   全局 limit 在**所有层扫完后**统一生效（见下面的排序+截断）。
        const room = Math.max(0, cap - tierSpend);
        if (room <= 0) break;
        if (cost > room) continue;
        tierSpend += cost;
        if (tierSpend + cost > nonArchiveBudget && tier !== 'archive') {
          // 超出非 archive 总预算 ⇒ 这一层到此为止（但别的层还有自己的份额）
          if (tierSpend >= nonArchiveBudget) break;
        }
      }
      injected.push({ ...row, line, _cost: cost, _tierSpend: tierSpend });
    }
  }

  // ── 统一排序 + 截断 ──────────────────────────────────────────
  //
  // 分层预算仍然有效（每层收了 cap 那么多），但**谁能进最终名单**由
  // `tierAdjusted` 决定 —— 这才是"cold 需要更相关才能胜出，但不是一票否决"。
  //
  // ⚠️ **模型规划的 tier 有优先权**（`primary`）。
  //   模型明确说"这次要 archive"时，archive 应**领衔** ——
  //   那是它对当前任务的判断，不该被一条冷记忆的相关性覆盖。
  //   （这与"cold 不被一票否决"不冲突：规划优先是**另一条**规则。）
  const ordered = injected
    .slice()
    .sort((a, b) => {
      if (primary) {
        const ap = a.tier === primary ? 1 : 0;
        const bp = b.tier === primary ? 1 : 0;
        if (ap !== bp) return bp - ap;   // 规划的层在前
      }
      return (b.tierAdjusted ?? 0) - (a.tierAdjusted ?? 0);
    });

  for (const row of ordered) {
    if (picked.length >= limit) break;
    const cost = row._cost;
    if (row.tier === 'archive') {
      if (chars + cost > effectiveMaxChars) continue;
    } else {
      if (chars + cost > nonArchiveBudget) continue;
    }
    const { _cost, _tierSpend, ...rest } = row;
    picked.push(rest);
    chars += cost;
    tierChars[row.tier] = (tierChars[row.tier] ?? 0) + cost;
    tierCounts[row.tier] = (tierCounts[row.tier] ?? 0) + 1;
  }

  /**
   * Fallback: if the plan's preferred family yielded nothing, do not return an
   * empty answer. A plan that asks for "archive" when the archive is empty
   * must degrade to the concrete facts, not to silence.
   */
  if (!picked.length && primary) {
    const fallbackOut = recall(db, {
      ...req,
      plan: null,
      useGraph,
      graphNeighbours,
    });
    return { ...fallbackOut, plan, planFallback: true };
  }

  return {
    picked,
    chars,
    text: picked.map((p) => p.line).join('\n'),
    plan,
    tiers: tierCounts,
    tierChars,
    graphExpanded: expanded.length,
  };
}

/**
 * Plan a recall for a request (the model decides the tier + budget).
 * Thin wrapper so callers do not need to know the module layout.
 *
 * @param {object} opts - see progressive.planRecall
 */
export async function planTieredRecall(opts) {
  return planRecall(opts);
}

/** Persist the shadow decision (also used by the report to compute hit quality). */
export function logShadow(db, { query, picked, chars, session_id = null, would_inject = true, plan = null }) {
  db.prepare(
    'INSERT INTO recall_shadow(at, session_id, query, picked, chars, would_inject) VALUES(?,?,?,?,?,?)',
  ).run(Date.now(), session_id, String(query).slice(0, 500),
    JSON.stringify(picked.map((p) => ({ id: p.id, score: Number(p.score?.toFixed?.(4) ?? 0), tier: p.tier ?? null }))),
    chars, would_inject ? 1 : 0);
}

/**
 * Note use of a recalled row (drives idle-based retirement and tier assignment).
 *
 * ⚠️ 2026-12-09（审阅意见）：**"被选中"和"被使用"必须分开计数**。
 *
 * 原来的 `markRecalled()` 只涨一个 `recall_count`，而 nightly 的**影子召回**
 * 也调它。于是形成正反馈：
 *
 *   影子召回选中 → recall_count+1 → 进 hot 层 → 后续影子召回更容易选中它
 *
 * 这是检索机制在**强化自己的偏好**，不是真实的使用信号——
 * 和"用同一个反馈源强化自己"是同一类错误。
 *
 * ⇒ 现在有四个计数，各有语义：
 *   shadow_selected_count —— 影子召回选中（**模拟**，不能当使用证据）
 *   injected_count       —— 真正进入模型上下文
 *   used_count           —— 有证据表明被实际运用
 *   effective_count      —— 使用后确实产生有效贡献
 *
 * **hot/warm 的划分只看后三个**（见 tiers.mjs 的 activityOf）。
 *
 * 本函数保留为**影子**计数器的专用入口（名字改过以免再被误用）；
 * 真实注入/使用分别由 markInjected / markUsed / markEffective 记录。
 */
export function markRecalled(db, ids) {
  return markShadowSelected(db, ids);
}

/**
 * Record a SHADOW selection (simulation only — must not drive activity tiers).
 * @param {object} db
 * @param {string[]} ids
 */
export function markShadowSelected(db, ids) {
  const now = Date.now();
  const stmt = db.prepare(
    'UPDATE cognition SET shadow_selected_count = shadow_selected_count + 1, '
    + 'recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?',
  );
  for (const id of ids) stmt.run(now, id);
}

/**
 * Record that a row actually entered the model's context.
 * @param {object} db
 * @param {string[]} ids
 */
export function markInjected(db, ids) {
  const now = Date.now();
  const stmt = db.prepare(
    'UPDATE cognition SET injected_count = injected_count + 1, last_injected_at = ? WHERE id = ?',
  );
  for (const id of ids) stmt.run(now, id);
}

/**
 * Record evidence that a row was actually used by the agent.
 * @param {object} db
 * @param {string[]} ids
 */
export function markUsed(db, ids) {
  const now = Date.now();
  const stmt = db.prepare(
    'UPDATE cognition SET used_count = used_count + 1, last_used_at = ? WHERE id = ?',
  );
  for (const id of ids) stmt.run(now, id);
}

/**
 * Record that a used row produced an effective contribution.
 * @param {object} db
 * @param {string[]} ids
 */
export function markEffective(db, ids) {
  const stmt = db.prepare(
    'UPDATE cognition SET effective_count = effective_count + 1 WHERE id = ?',
  );
  for (const id of ids) stmt.run(id);
}
