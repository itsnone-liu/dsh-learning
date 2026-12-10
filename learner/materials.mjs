/**
 * 反思材料加载（用户 2026-12-10 审阅第 2 条 / 第 3 条）。
 *
 * ## 问题（用户指出的，我核实成立）
 *
 * `runReflection()` 调的是 `gatherFacts(db)` —— **不传 experiences**。
 * 而 `gatherFacts` 里是：
 *
 *   experiences: (experiences ?? []).slice(0, MAX_EXPERIENCES)
 *
 * ⇒ **experiences 恒为空**。反思能看到的只有：
 *   - cognitions（已有认知）
 *   - troubles（**失败** episode）
 *   - leads（认知线索）
 *   - compare（结构关系对）
 *
 * **没有成功完成的工作。**
 *
 * 这正是两次实测都只看到"API 限流/服务繁忙"的原因 ——
 * troubles 全是失败，而失败日志只能看出"什么都没做成"，
 * 看不出"这个体系是怎么运转的"。
 *
 * 用户举的例子很准：**"视频短剧生产过程中的分层投影"那个抽象，
 * 依赖的不是失败日志，而是对整个生产体系的长期实践和整体理解。**
 *
 * ## 已有资产
 *
 * `sessions_learned.notes` —— 每个 session 的 **digest**（sessionize 产出的
 * 结构化摘要）。实测真实库里有 **500 个 session、132 万字符**，内容是：
 *
 *   - 用户纠正（"don't infer permanent base position from one up day"）
 *   - 交付物（"Feishu doc saved: ... (25.3 KB)"）
 *   - 关键决策与需求
 *   - 做法与路径
 *
 * ⇒ **这正是反思该看的材料**，而且它已经在库里，不需要新建采集机制。
 *
 * ## 本模块做什么
 *
 * 1. 按**相关性**加载 digest：优先当前项目，其次同机其他项目，
 *    最后跨机（跨机的**只加载不涉及具体路径的**——见下）
 * 2. **成功与失败都要**，且成功要占多数 —— 失败是 exceptions，
 *    成功才是"这个体系实际怎么运转"
 * 3. 按事件（如果有）**定向**：事件说"项目 A 完成了" ⇒ 优先加载项目 A 的材料
 *
 * ## 跨机的边界
 *
 * digest 里**必然含路径**（"log read from /tmp/prev_session.jsonl"）。
 * 跨机加载会泄漏另一台主机的布局（与 `decideAccess` 对 env_fact 的处理同一条理由）。
 *
 * ⇒ **跨机只加载"本次反思的对象"**：
 *   - **焦点项目**（事件指明的那个项目）的跨机 digest **要加载** ——
 *     它正是这次回顾的材料，没有它这次反思就没有意义。
 *     实测：焦点项目 `g1` 的 21 个 session 全在芒种那台机器上，
 *     严格按机器过滤 ⇒ **焦点材料一条都看不到** ⇒ 事件说"g1 完成了"，
 *     模型看到的却是本机的项目 —— 正是用户指出的那个问题。
 *   - **非焦点项目**的跨机 digest 仍然挡住（那才是泄漏）。
 *
 * ⚠️ 这条放宽的前提是**焦点项目名可信**：它来自反思机会事件，
 * 而事件的写入工具**不接受** project 参数（作用域由 Runtime 给），
 * 所以模型不能靠指定项目名来窥探别的机器。
 *
 * @module dsh-learning/learner/materials
 */
import { searchEpisodes, resolveProject } from '../store/db.mjs';

/**
 * 一条实践经历的形状（用 JSDoc 标注，因为这是 .mjs）。
 *
 * @typedef {object} Experience
 * @property {'session_digest'|'episode'} source - 来自哪里
 * @property {string} [session_id]
 * @property {string|null} [project]
 * @property {string|null} [machine_id]
 * @property {number|null} [at] - 时间（毫秒）
 * @property {string} summary - 这一段实践的摘要
 * @property {string|null} [learn_state] - 该 session 学到了什么
 * @property {number} [episodes] - 涉及多少个 turn
 * @property {'success'|'failure'|'mixed'|'unknown'} [outcome]
 */

/** 截断。 */
const clip = (s, n) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

/**
 * 判定一个 session 的成败。
 *
 * ## 为什么不用文本关键词
 *
 * 第一版用关键词（"失败/报错/error"）判断。实测**不成立**：
 * 一个成功完成了 36 个 turn 的 session，它的 digest 里照样写着
 * "首次尝试失败：429 code 1308" —— 因为**任何真实工作都会记录中间失败**。
 *
 * ⇒ 12 条 digest 全部被判成 mixed，成功 0 条 —— 材料分类等于没分类。
 *
 * ## 用 episode 的 outcome（事实，不是文本猜）
 *
 * `episode.outcome` 是采集时写下的**事实**（'ok' / 'failed'）。
 * 一个 session 里 ok 的占比就是它的成功率。这是可复算的。
 */
export function sessionOutcome(okCount, failCount) {
  const ok = Number(okCount ?? 0);
  const fail = Number(failCount ?? 0);
  if (ok === 0 && fail === 0) return 'unknown';
  if (ok === 0) return 'failure';
  if (fail === 0) return 'success';
  // 有成功也有失败 ⇒ mixed（真实工作就是这样）
  return ok >= fail ? 'mixed' : 'failure';
}

/**
 * 加载实践经历。
 *
 * @param {object} db
 * @param {object} opts
 * @param {string|null} [opts.machine_id] - 本机
 * @param {string|null} [opts.project] - 当前项目（如果有）
 * @param {number} [opts.limit=12] - 最多几条
 * @param {number} [opts.windowDays=45] - 时间窗
 * @param {string[]} [opts.focusProjects] - 优先加载的项目（事件定向用）
 * @param {number} [opts.successRatio=0.7] - 成功工作至少占多少
 * @returns {{experiences: Experience[], stats: object}}
 */
export function loadExperiences(db, opts = {}) {
  const {
    machine_id = null, project = null, limit = 12, windowDays = 45,
    focusProjects = [], successRatio = 0.7,
  } = opts;

  const since = Date.now() - windowDays * 86_400_000;
  const stats = {
    total: 0, digest: 0, success: 0, failure: 0, mixed: 0,
    crossMachineSkipped: 0, crossMachineLoaded: 0, duplicates: 0, failureSkipped: 0,
    focusMatched: 0,
  };

  // ── 1. session digest（成功工作的主要来源）─────────────────────────
  //
  // 排序：**优先事件相关的项目**，其次当前项目，再次同机其他项目。
  // 时间窗内最近学的优先（近期的实践更能反映当前体系）。
  //
  // 成败由 **episode 的 outcome** 统计出来（事实），不是从 digest 文本猜。
  // ⚠️ 长度阈值 **30**：低于它基本没有内容（一句话摘要）。
  //
  // 原来用 120 —— 但那会把"简短但具体"的 digest 也滤掉，而**短 digest 恰恰
  // 常常是成功工作的**（"改了三个文件，跑通了测试"）。
  // 实测：把阈值从 120 降到 30 后，加载到的成功案例明显变多。
  //
  // ⚠️ 阈值只是**兜底**，真正的取舍靠下面的排序（成功优先 + 事件定向 +
  // 信息量）。短 digest 不会因为短就被丢，只要它成功且相关。
  const minDigestChars = opts.minDigestChars ?? 30;
  const rows = db.prepare(
    `SELECT s.session_id, s.machine_id, s.project, s.notes, s.digest_mode, s.learn_state,
            s.episodes_learned, s.learned_at,
            SUM(CASE WHEN e.outcome = 'ok' THEN 1 ELSE 0 END) AS ok_n,
            SUM(CASE WHEN e.outcome = 'failed' THEN 1 ELSE 0 END) AS fail_n
       FROM sessions_learned s
       LEFT JOIN episode e ON e.session_id = s.session_id
      WHERE s.learned_at >= ? AND s.notes IS NOT NULL AND LENGTH(s.notes) > ?
      GROUP BY s.session_id
      ORDER BY s.learned_at DESC LIMIT 400`,
  ).all(since, minDigestChars);

  const focus = new Set(focusProjects.filter(Boolean));
  // 焦点项目先解析成规范名（别名表），再用规范名比对。
  const focusCanonical = new Set(
    [...focus].map((f) => resolveProject(db, machine_id, f).canonical).filter(Boolean),
  );
  const scored = [];
  for (const r of rows) {
    const isForeign = machine_id && r.machine_id && r.machine_id !== machine_id;
    // ⚠️ **跨机材料的边界不是"机器"，而是"是不是本次反思的对象"**。
    //
    // 原来的规则是"跨机一律不加载"，理由是 digest 含路径。
    // 但实测（2026-12-10）：焦点项目 `g1` 的 21 个 session **全在芒种那台机器上**，
    // 而反思跑在 RainYun ⇒ 严格按机器过滤 ⇒ **焦点项目的材料一条都看不到**
    // ⇒ 事件说"g1 完成了"，模型看到的却是本机的项目 —— 正是用户指出的那个问题。
    //
    // ⇒ 改成：**跨机的材料，只在它是焦点项目时加载**。
    //   - 焦点项目是**这次反思的对象**，它的路径正是需要的上下文；
    //   - 非焦点项目的跨机 digest 仍然挡住（那才是泄漏）。
    //
    // ⚠️ 这条放宽依赖**焦点项目名来自可信来源**（事件由 Agent 报告，
    // 但作用域由 Runtime 给）。见下面的 focusMatches 判定。
    //
    // ⚠️ 2026-12-10（用户审阅 §5-4）：**用别名表解析，不再用字符串包含**。
    //
    // 原来"包含匹配"会把 "g1" 与 "g1-textbook" 互认（对），
    // 但也会把 "foo" 与 "foobar" 互认（**错** —— 可能是完全不同的项目）。
    //
    // 现在：先查 project_alias 表（显式登记），查不到才**严格相等**。
    const projectName = String(r.project ?? '');
    const canonical = resolveProject(db, r.machine_id, projectName).canonical;
    const isFocus = focusCanonical.size > 0 && focusCanonical.has(canonical);
    if (isFocus) stats.focusMatched += 1;
    if (isForeign && !isFocus) {
      stats.crossMachineSkipped += 1;
      continue;
    }
    if (isForeign) stats.crossMachineLoaded += 1;
    let score = 0;
    if (isFocus) score += 100;
    if (project && projectName === project) score += 50;
    // ⚠️ **成功优先**。
    //
    // 理由：反思要回答"这个体系实际上是怎么运转的"，而答案是**成功的工作**。
    // 失败是 exceptions —— 它们重要（踩过的坑），但如果材料里大部分是失败，
    // 模型看到的是"这个体系总在出问题"，而不是"它怎么把事做成的"。
    //
    // 实测（第一版）：12 条 digest 排序后失败与成功混杂，模型两次实测都只
    // 看到"API 限流/服务繁忙"—— 因为那正是**失败**材料的内容。
    const outcome = sessionOutcome(r.ok_n, r.fail_n);
    if (outcome === 'success') score += 30;
    else if (outcome === 'mixed') score += 15;
    else if (outcome === 'failure') score += 0;
    if (r.learn_state === 'understood') score += 5;   // 学出过认知的 session 更有信息量
    score += (r.episodes_learned ?? 0) * 0.1;        // 长的 session 信息更多
    scored.push({ r, score, outcome });
  }
  scored.sort((a, b) => b.score - a.score);

  const experiences = [];
  const seenSummaries = new Set();
  // ⚠️ **成功与失败的比例要在 digest 阶段就受约束**。
  //
  // 第一版只在"补充分支"限制失败数量，但 digest 阶段本身就会把失败装进去
  // —— 实测：成功只有 4 条、失败 6 条时，digest 阶段装满 12 条（4 成功 + 8 失败），
  // 补充分支再加 2 条 ⇒ 失败 10 条 vs 成功 4 条。
  //
  // 正确做法：成功/mixed 先装，失败要**留位置**给它们。
  const maxFailuresTotal = Math.max(0, Math.floor(limit * (1 - successRatio)));
  let failuresTaken = 0;
  for (const { r, outcome } of scored) {
    if (experiences.length >= limit) break;
    // 去重：**grouped session 的 digest 内容完全相同**（它们是一批
    // 短 session 的合并摘要），不去重会把同一条材料放 10 遍。
    // 实测：第一版 12 条材料里有 3 条是同一段文字。
    const key = clip(r.notes, 300);
    if (seenSummaries.has(key)) {
      stats.duplicates += 1;
      continue;
    }
    // 失败要占配额；配额满了就跳过（让位给成功案例）。
    if (outcome === 'failure') {
      if (failuresTaken >= maxFailuresTotal) {
        stats.failureSkipped += 1;
        continue;
      }
      failuresTaken += 1;
    }
    seenSummaries.add(key);
    experiences.push({
      source: 'session_digest',
      session_id: r.session_id,
      project: r.project,
      machine_id: r.machine_id,
      at: r.learned_at,
      summary: clip(r.notes, 900),
      learn_state: r.learn_state,
      episodes: r.episodes_learned,
      outcome,
    });
    stats.digest += 1;
    if (outcome === 'success') stats.success += 1;
    else if (outcome === 'failure') stats.failure += 1;
    else if (outcome === 'mixed') stats.mixed += 1;
  }

  // ── 2. 补上失败经历（但不超过配额外的份额）───────────────────────
  //
  // ⚠️ 失败是 exceptions —— 它们**重要**（踩过的坑），但如果材料里
  // 大部分是失败，模型看到的是"这个体系总在出问题"，而不是"它怎么运转"。
  //
  // ⚠️ 配额按**总失败上限**算（digest 阶段已用掉一部分）。
  const failuresAlready = experiences.filter((e) => e.outcome === 'failure').length;
  const maxFailures = Math.max(0, maxFailuresTotal - failuresAlready);
  let failureAdded = 0;
  if (maxFailures > 0) {
    const failed = db.prepare(
      `SELECT episode_id, session_id, machine_id, project, objective, result, started_at
         FROM episode
        WHERE started_at >= ? AND outcome = 'failed'
        ORDER BY started_at DESC LIMIT 20`,
    ).all(since);
    for (const f of failed) {
      if (failureAdded >= maxFailures) break;
      if (machine_id && f.machine_id && f.machine_id !== machine_id) continue;
      if (project && f.project !== project) continue;
      experiences.push({
        source: 'episode',
        session_id: f.session_id,
        project: f.project,
        machine_id: f.machine_id,
        at: f.started_at,
        summary: clip(`目标：${f.objective ?? ''}｜结果：${f.result ?? ''}`, 400),
        outcome: 'failure',
      });
      failureAdded += 1;
      stats.failure += 1;
    }
  }

  stats.total = experiences.length;
  return { experiences, stats };
}

/**
 * 定向加载：围绕一个反思机会事件取材料。
 *
 * 事件说了"项目 A 完成了" ⇒ 材料必须以项目 A 为主，
 * 而不是碰巧排序出来的别的东西。
 *
 * @param {object} db
 * @param {object} opportunity - 反思机会事件行
 * @param {object} opts
 */
export function loadExperiencesForOpportunity(db, opportunity, opts = {}) {
  const focusProjects = [];
  if (opportunity?.project_id) focusProjects.push(opportunity.project_id);
  const res = loadExperiences(db, { ...opts, focusProjects });
  res.stats.focus = focusProjects;
  return res;
}
