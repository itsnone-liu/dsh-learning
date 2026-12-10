/**
 * 低频反思入口（方案 §6 / P1-2）。
 *
 * ## 反思 ≠ 认知重构（用户 2026-12-10 评审的纠正）
 *
 * 反思是**重新审视已有的认知体系**。它的结果**不只有"重构"或"不重构"**，
 * 而是五种（见 `REFLECTION_OUTCOMES`）：
 *
 * | 结果 | 后续行为 |
 * |---|---|
 * | `sufficient`     | 现有体系足够有效 —— **不做任何改变** |
 * | `gap`            | 发现具体知识不足 —— 补充认知 |
 * | `correction`     | 发现已有认识错误 —— 修订认知 |
 * | `abstraction`    | 发现不同经验具有共同结构 —— 形成抽象 |
 * | `reconstruct`    | 发现体系性难题 —— 开展跨领域类比与重构 |
 *
 * ⚠️ **不能把反思做成"framework 生成模块"**。那会让"不改变"变成失败，
 * 于是系统被推向"每周产出一个新框架"——正是"为产出而产出"。
 *
 * ## 不设目标比例（用户明确纠正）
 *
 * 交接文档第十一节曾写"指标应是'不需要'的占比 —— 十周九周说'不需要'是健康的"。
 * **这条已被用户纠正**：不需要设任何目标比例。
 *
 * 十次反思全部不产生新框架是正常的；连续几次都产生有价值认识也是正常的。
 * 比例是外部强加的优化目标，会反向污染判断。**只记录，不考核。**
 *
 * ## 触发方式
 *
 * P1-2 只做**低频周期回顾**这一种。项目完成/瓶颈（P1-1）是另外两种，
 * 它们需要"项目事件"通道，本轮不做。
 *
 * 反思**由模型自主决定**是否需要深入研究，但**入口本身**由程序提供
 * （低频、有预算、可跳过）。
 *
 * @module dsh-learning/learner/reflect
 */
import { complete, LlmError, isContentBlocked, withModel } from './llm.mjs';
import { withProvider } from './llm.mjs';
import { gatherFacts } from './reconstruct.mjs';
import { loadExperiences } from './materials.mjs';
import {
  insertCognition, recordStage, recordTrail, getCognitionById, listNotes,
  updateNoteStatus, noteCounts,
} from '../store/db.mjs';
import { applyCandidate } from './curate.mjs';
import { randomUUID } from 'node:crypto';

const clip = (s, n) => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

/**
 * 五种反思结果。
 *
 * `sufficient` 是一等结果，不是"什么都没发生"。
 */
export const REFLECTION_OUTCOMES = [
  'sufficient',    // 现有体系足够有效，不做改变
  'gap',           // 具体知识不足 → 补充认知
  'correction',    // 已有认识错误 → 修订认知
  'abstraction',   // 不同经验有共同结构 → 形成抽象
  'reconstruct',   // 体系性难题 → 跨领域类比与重构
];

/**
 * 反思的输出契约。
 *
 * 关键点：**`sufficient` 是一个合法的、完整的答案**，不需要理由之外的任何东西。
 * 而 `reconstruct` 需要 `new_question` + `how_to_check` —— 因为"重构"
 * 是最容易被滥用的一类（听起来深刻但没法检验）。
 */
export const REFLECTION_PROMPT = `你是一个在长期工作中积累了大量认知的 Agent，现在做一次**全局回顾**。

# 一、现实材料

## 本次反思的触发事件（如果有，说明这次回顾的焦点）
{opportunity}

## 实践经历（反复遇到的问题、成功与失败）
{experiences}

## 现有认知（已经形成的概念、方法及框架）
{cognitions}

## 体系性难题（长期未解决的矛盾与瓶颈）
{troubles}

## 认知线索（这个 Agent 在**正常工作**中记下的联想、矛盾感、"现有框架解释不足"）
{leads}

## 值得比较的认知对（程序按结构关系筛出的候选，**是否真矛盾由你判断**）
{compare}

# 二、你的任务

**先回顾，后判断。** 回顾整个问题与你已有的方法，而不是只扫描认知节点之间
有没有文字矛盾。

现有体系能解释这些材料吗？哪里还缺？哪里其实是错的？有没有两件不同的事
其实共享同一个结构？

判断依据（是判断的参考，不是清单，也不是必须满足多少次失败才能启动的门槛）：
- 已有方法经过多次改进，仍然无法解决根本问题
- 不同问题反复出现相似的失败结构
- 已有认知之间产生无法消解的矛盾
- 局部解决方案越来越多，但整个体系越来越复杂
- 现有理论能够描述现象，却不能解释现象
- 出现具有较高价值、但原有体系无法处理的新问题

**这些不是硬编码的触发词**，而是供你自主判断的依据。
有时一个重大现象就足以推动认知突破，不必机械等待大量经历。

**"值得比较的认知对"只是候选**，它们**不保证**彼此矛盾 —— 是否真矛盾由你判断。

**认知线索同样只是线索。** 它可能是真洞察，也可能只是当时的错觉。
它值得看，是因为它**指向了某个问题**，不是因为它已经成立。

# 三、输出（只输出一个 JSON 对象，不要别的）

**"不需要改变"是一个完全合法且经常正确的答案。** 不要为了产出而产出。

如果你判断 outcome 是 **reconstruct**，还要决定**要不要继续深入研究**：

- 加 「needs_research: true」 —— 这个方向值得用多轮研究去查证
  （用只读工具查经历、找反例、确认借用结构的适用边界），再形成框架。
- 加 「needs_research: false」 —— 你**已经**能给出这个方向了，
  进一步研究不会增加认识。（一次反思就够，不需要强制再跑一轮研究。）

省略这个字段视为 true。

选择 **outcome**：

- **"sufficient"** —— 现有体系足够有效，这次回顾没有发现需要改变的东西。
  只需要给一个 reason 说明你看到了什么。
- **"gap"** —— 发现**具体知识不足**（缺一个事实、缺一条路径、缺一个判据）。
  需要给 「question」（缺的是什么）与 「evidence」（在哪些经历里看出来的）。
- **"correction"** —— 发现**已有认识是错的**（被后来的证据否定）。
  需要给 「target」（哪条认知，cog_xxx）与 「why_wrong」（错在哪）。
- **"abstraction"** —— 发现**不同经验具有共同结构**（还不必是框架）。
  需要给 「content」（这个共同结构是什么）与 「evidence」（来自哪些经历）。
- **"reconstruct"** —— 发现**体系性难题**，现有框架处理不了，
  需要换一种理解方式（可能借用别的领域的结构）。
  需要给 「direction」（新理解方向）、「borrowed_from」（借自哪里）、
  「new_question」（当前体系推不出的新问题，**必填**）、
  「how_to_check」（怎么检验，**必填**）。

各 outcome 的字段：

{{
  "outcome": "sufficient" | "gap" | "correction" | "abstraction" | "reconstruct",
  "reason": "这次回顾看到了什么（所有 outcome 都要给）",
  "question": "outcome=gap 时：具体缺什么",
  "target": "outcome=correction 时：cog_xxx",
  "why_wrong": "outcome=correction 时：错在哪",
  "content": "outcome=abstraction 时：这个共同结构是什么（<=800 字符）",
  "direction": "outcome=reconstruct 时：新的理解方向",
  "borrowed_from": "outcome=reconstruct 时：借自哪个领域的什么结构（必填）",
  "new_question": "outcome=reconstruct 时：当前体系推不出的新问题（必填）",
  "how_to_check": "outcome=reconstruct 时：怎么检验它（必填）",
  "origin": "induction（从我们的经历归纳）| analogy（借了别的领域的结构）| external（来自外部资料）",
  "needs_research": true,
  "evidence": ["session-abc:12", "session-def:40"],
  "confidence": 0.0-1.0
}}

**证据规则**：只引用你**真的看到过**的 id（从材料里原样复制），不要编造。

「reconstruct」 的两个必填项缺一不可 —— 说不出新问题、也检验不了的框架，
只是听起来深刻，不是认识。
"outcome": "sufficient" 是正确答案，不需要为它找理由之外的产出。
`;

/**
 * 解析模型输出。
 *
 * @returns {{ok:true, reflection:object} | {ok:false, error:string}}
 */
export function parseReflection(text) {
  const raw = String(text ?? '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : raw).trim();
  let obj;
  try {
    obj = JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    if (start === -1) return { ok: false, error: 'not_json' };
    try { obj = JSON.parse(body.slice(start)); } catch { return { ok: false, error: 'bad_json' }; }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'not_an_object' };
  const outcome = String(obj.outcome ?? '').trim().toLowerCase();
  if (!REFLECTION_OUTCOMES.includes(outcome)) {
    return { ok: false, error: `unknown_outcome:${outcome || '(空)'}` };
  }
  if (!String(obj.reason ?? '').trim()) {
    // 没有理由的反思结论无法追溯 ⇒ 不能落库。
    return { ok: false, error: 'no_reason' };
  }
  return { ok: true, reflection: { ...obj, outcome } };
}

/**
 * 校验各 outcome 的必填字段。
 *
 * @returns {string[]} 问题列表；空数组表示通过
 */
export function validateReflection(r) {
  const problems = [];
  if (!r || typeof r !== 'object') return ['反思不是对象'];
  const outcome = String(r.outcome ?? '');
  if (!REFLECTION_OUTCOMES.includes(outcome)) return [`未知 outcome: ${outcome}`];
  if (!String(r.reason ?? '').trim()) problems.push('缺 reason');

  if (outcome === 'gap') {
    if (!String(r.question ?? '').trim()) problems.push('gap 需要 question（缺什么）');
    if (!Array.isArray(r.evidence) || r.evidence.length === 0) {
      problems.push('gap 需要 evidence（在哪些经历里看出来的）');
    }
  }
  if (outcome === 'correction') {
    if (!String(r.target ?? '').trim()) problems.push('correction 需要 target（哪条认知）');
    if (!String(r.why_wrong ?? '').trim()) problems.push('correction 需要 why_wrong（错在哪）');
  }
  if (outcome === 'abstraction') {
    const content = String(r.content ?? '').trim();
    if (content.length < 6) problems.push('abstraction 需要 content（这个共同结构是什么）');
  }
  if (outcome === 'reconstruct') {
    for (const field of ['direction', 'borrowed_from', 'new_question', 'how_to_check']) {
      if (!String(r[field] ?? '').trim()) problems.push(`reconstruct 需要 ${field}`);
    }
  }
  return problems;
}

/**
 * 把一次反思落成**可追溯的记录**。
 *
 * ⚠️ **反思不等于产出认知**。
 *
 * - `sufficient` ⇒ 只留记录，不写 cognition。
 * - `gap` ⇒ 留记录 + 把问题挂成一条**认知线索**（待研究材料），
 *   **不直接**写成一条已成立的认识。
 * - `correction` ⇒ 留记录 + 把目标认知标为**待复核**（不是直接 retire）。
 * - `abstraction` ⇒ 留记录 + 作为 candidate 认知走**正常闸门**
 *   （证据、去重、容量、晋升全照常）。
 * - `reconstruct` ⇒ 留记录 + 作为 candidate framework 走正常闸门。
 *
 * 为什么要这么分：反思是**判断**，不是**证据**。只有它引用的经历
 * 本身才是证据。所以除 `abstraction`/`reconstruct` 之外，
 * 反思不会凭空造出认识。
 */
export function persistReflection(db, reflection, { machine_id = null, project = null } = {}) {
  const outcome = String(reflection.outcome ?? '').trim();
  const now = Date.now();
  const result = { outcome, action: 'recorded', cognition_id: null, note_id: null, id: null };

  if (outcome === 'sufficient') {
    // 不改变 = 完整的结果。不写 cognition，不退任何东西。
    recordStage(db, { stage: 'reflect', signal: 'sufficient', value: 0 });
    return result;
  }

  if (outcome === 'gap') {
    // 缺什么 ⇒ 记一条线索，等常规研究去查。
    const noteId = insertNoteClue(db, {
      question: String(reflection.question ?? reflection.reason ?? '').slice(0, 300),
      content: `反思发现的认知缺口：${clip(reflection.reason, 400)}`,
      related_refs: (reflection.evidence ?? []).map(String),
      machine_id, project,
    });
    recordStage(db, { stage: 'reflect', signal: 'gap', value: 1 });
    result.note_id = noteId;
    result.action = 'clue_recorded';
    return result;
  }

  if (outcome === 'correction') {
    // 已有认识可能错了 ⇒ **只记录复核请求，不降级**。
    //
    // ⚠️ 2026-12-10（用户审阅第 6 条）：原来这里直接把 active 降成 candidate。
    // 问题是**反思没有证据**：
    //   - 反思是**判断**，它看到的材料（digest 摘要）本来就是二手的；
    //   - 一条认知可能只在**某个作用域**里错了，而模型没有那作用域的完整信息；
    //   - 没有证据就降级 ⇒ 一次不准确的反思就能让一条有效认知失效。
    //
    // ⇒ 降级应该**依据进一步研究**决定，而不是依据一次回顾。
    // 所以这里落成一条**待复核的线索**（进研究材料，由常规研究去查证）。
    const target = String(reflection.target ?? '').trim();
    const row = target ? getCognitionById(db, target) : null;
    const noteId = insertNoteClue(db, {
      question: `复核请求：${clip(reflection.target ?? '(未指明)', 80)}`,
      content: `反思认为某条认知可能是错的（${clip(reflection.why_wrong ?? reflection.reason, 400)}）。`
        + '需要进一步研究查证后再决定是否降级 —— 反思本身不构成证据。',
      related_refs: [
        ...(reflection.evidence ?? []).map(String),
        ...(row ? [row.id] : []),
      ],
      machine_id, project,
    });
    recordStage(db, {
      cognition_id: row?.id ?? null,
      stage: 'reflect',
      signal: row ? 'correction_review_requested' : 'correction_target_missing',
      value: 1,
    });
    result.note_id = noteId;
    result.action = 'review_requested';
    result.id = row?.id ?? null;
    return result;
  }

  // abstraction / reconstruct ⇒ 走正常闸门。
  //
  // ⚠️ 2026-12-10（用户审阅 §5-1）：**reflect 且 needs_research 时不直接存框架**。
  //
  // 原来的顺序是"先存反思提出的框架 → 再研究 → 研究可能又存一个框架"
  // ⇒ 同一次认知探索产生**两条相互重复甚至矛盾的候选认识**。
  //
  // 现在的规则：
  //   - needs_research !== false（要研究）⇒ **只存问题和初步线索**，
  //     让研究循环产出正式框架。（研究否定了最初想法 ⇒ 这条线索就是演化历史）
  //   - needs_research === false（模型说已经够了）⇒ 直接存框架。
  if (outcome === 'reconstruct' && reflection.needs_research !== false) {
    const clueId = insertNoteClue(db, {
      question: `待研究的体系性问题：${clip(reflection.reason, 200)}`,
      content: [
        `初步方向：${clip(reflection.direction, 300)}`,
        reflection.borrowed_from ? `借自：${clip(reflection.borrowed_from, 150)}` : '',
        reflection.new_question ? `要检验的新问题：${clip(reflection.new_question, 200)}` : '',
        reflection.how_to_check ? `怎么检验：${clip(reflection.how_to_check, 150)}` : '',
      ].filter(Boolean).join('；'),
      related_refs: (reflection.evidence ?? []).map(String),
      machine_id, project,
    });
    recordStage(db, { stage: 'reflect', signal: 'reconstruct:clue_pending_research', value: 1 });
    result.note_id = clueId;
    result.action = 'clue_pending_research';
    return result;
  }

  const kind = outcome === 'reconstruct' ? 'framework' : 'insight';
  const content = String(
    outcome === 'reconstruct' ? reflection.direction : reflection.content,
  ).trim();
  if (content.length < 6) {
    recordStage(db, { stage: 'reflect', signal: `${outcome}:too_short`, value: 0 });
    result.action = 'rejected';
    return result;
  }
  // ⚠️ 2026-12-10（用户审阅第 6 条）：**作用域要正确继承**。
  //
  // 原来固定 `scope: 'machine'` —— 反思产生的认知一律是 machine 级，
  // 丢掉了项目维度。改成：
  //   - 给了项目 ⇒ project 级（更精确，别人看不到）
  //   - 没给项目 ⇒ machine 级（这个 agent 的所有项目都能用）
  //
  // ⚠️ 注意 `applyCandidate` 里 scope='project' 时会用 `ctx.project`，
  // 所以 machine_id / project 都要传对。
  const scope = project ? 'project' : 'machine';
  const candidate = {
    kind,
    scope,
    confidence: Math.max(0, Math.min(1, Number(reflection.confidence ?? 0.5))),
    content: clip(content, kind === 'framework' ? 1200 : 800),
    evidence: (reflection.evidence ?? []).map(String),
    origin: ['induction', 'analogy', 'external'].includes(String(reflection.origin))
      ? String(reflection.origin)
      : (outcome === 'reconstruct' ? 'analogy' : 'induction'),
  };
  if (outcome === 'reconstruct') {
    candidate.new_question = String(reflection.new_question ?? '').slice(0, 400);
    candidate.boundary = `检验方式：${String(reflection.how_to_check ?? '').slice(0, 300)}`;
    candidate.counterexample = `借自：${String(reflection.borrowed_from ?? '').slice(0, 200)}`;
  }
  const applied = applyCandidate(db, candidate, {
    machine_id: machine_id ?? resolveMachineId(db),
    project: project ?? null,
    episode_id: null,
  });
  recordStage(db, {
    cognition_id: applied.id ?? null,
    stage: 'reflect',
    signal: `${outcome}:${applied.action}`,
    value: candidate.confidence,
  });
  result.cognition_id = applied.id ?? null;
  result.action = applied.action;
  return result;
}

/**
 * 解析一个可用于作用域的 machine id。
 *
 * 反思可能没有显式的 machine_id（调用方没给）—— 但 machine 级认知
 * 必须有 machine_id，否则它在别的机器上不可见，等于白存。
 *
 * 取库里出现最多的那个 machine（这个 agent 自己的机器），
 * 拿不到就退回 null（user 级认知不需要）。
 */
export function resolveMachineId(db) {
  const row = db.prepare(
    'SELECT machine_id, COUNT(*) n FROM cognition WHERE machine_id IS NOT NULL GROUP BY machine_id ORDER BY n DESC LIMIT 1',
  ).get();
  if (row?.machine_id) return row.machine_id;
  const ep = db.prepare(
    'SELECT machine_id FROM episode WHERE machine_id IS NOT NULL GROUP BY machine_id ORDER BY COUNT(*) DESC LIMIT 1',
  ).get();
  return ep?.machine_id ?? null;
}

/** 写一条线索（反思发现的缺口/待复核项）。 */
function insertNoteClue(db, { question, content, related_refs, machine_id, project }) {
  const now = Date.now();
  const id = `note_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  db.prepare(
    `INSERT INTO cognition_note(id, machine_id, project, task_ref, question, content,
       related_refs, status, merged_into, created_at, updated_at, seeded_at, deferred_at, count)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
  ).run(
    id, machine_id ?? '', project ?? null, null,
    String(question ?? '').trim() || '(未指明的问题)',
    String(content ?? '').trim(),
    JSON.stringify(related_refs ?? []),
    'pending', null, now, now, null, null,
  );
  return id;
}

/**
 * 跑一次低频反思。
 *
 * ⚠️ **允许"什么都不改变"**，而且这必须是一条**正常路径**：
 * `sufficient` 是完整的结果，不算失败，不消耗额外预算。
 *
 * @param {object} db
 * @param {object} cfg - 完整配置（含 cfg.llm）
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun=false]
 * @param {Function} [opts.completeFn] - 注入的模型调用（测试用）
 * @returns {Promise<object>} 统计 + 反思结果
 */
export async function runReflection(db, cfg, opts = {}) {
  const dryRun = opts.dryRun === true;
  const completeFn = opts.completeFn ?? complete;
  const opportunity = opts.opportunity ?? null;

  // 机会事件（方案 §6.3）提供**这次反思的焦点**：它说的是"什么值得回顾"，
  // 而不是泛泛地"回顾一下"。所以它进材料的第一位。
  const focusProjects = [];
  if (opportunity?.project_id) focusProjects.push(opportunity.project_id);

  // ⚠️ **实践经历必须自己加载**（用户 2026-12-10 审阅第 2 条）。
  //
  // `gatherFacts(db)` 不传 experiences ⇒ **experiences 恒为空**。
  // 那样反思只能看到 troubles（**失败**）+ cognitions + leads ——
  // 而任何真实工作都会记录中间失败，所以模型看到的全是"这个体系总在出问题"，
  // 看不到"它实际上怎么把事做成的"。
  //
  // 用户举的例子很准：**"视频短剧生产过程中的分层投影"那个抽象，
  // 依赖的不是失败日志，而是对整个生产体系的长期实践和整体理解。**
  //
  // ⇒ 复用已有的 session digest（实测真实库有 500 个 session、132 万字符），
  // **不新建经验收集机制**。
  const machine_id = opts.machine_id ?? null;
  const project = opts.project ?? null;
  // ⚠️ 2026-12-10（用户评审第 6 条）：**归属项目**与**取材范围**是两件事。
  //
  // 原来 nightly 只传 machine_id ⇒ `project` = null ⇒
  //   - 材料按 `focusProjects`（机会事件指定的焦点项目）来选 ✔
  //   - 但产出的**认知落成 machine 级**（`scope = project ? 'project' : 'machine'`）
  // ⇒ **材料归属与认知归属不一致**：为 A 项目回顾出来的认识，跑到了全局。
  //
  // ⇒ 归属项目 = 有焦点项目时用它，否则用 opts.project。
  //    ⚠️ 注意**不改** `project`（它限定取材范围），单开一个变量给写入用 ——
  //    否则会同时改变材料选取（那是有意设计的 focusProjects 机制）。
  const owningProject = opts.owningProject
    ?? (focusProjects[0] ?? project ?? null);
  const loaded = loadExperiences(db, {
    machine_id,
    project,
    focusProjects,
    limit: opts.experienceLimit ?? 12,
    windowDays: opts.experienceWindowDays ?? 45,
  });

  const facts = gatherFacts(db, {
    experiences: loaded.experiences.map((e) => ({
      session: e.session_id,
      project: e.project,
      outcome: e.outcome,
      summary: e.summary,
    })),
  });

  if (opportunity) {
    facts.opportunity = {
      id: opportunity.id,
      type: opportunity.type,
      summary: String(opportunity.summary ?? '').slice(0, 400),
      project: opportunity.project_id ?? null,
      stage: opportunity.task_or_stage_id ?? null,
      evidence_refs: (opportunity.evidence_refs ?? []).slice(0, 8),
    };
  }

  const llmCfg = cfg.llm ?? cfg;
  const { cfg: useCfg, provider, degraded, reason } = withProvider(llmCfg, 'reflect');
  const stats = {
    provider, degraded, reason: reason || null,
    calls: 0, outcome: null, error: null,
    problems: [], cognition_id: null, note_id: null, action: null,
    material: loaded.stats,
  };

  // 材料够不够？材料全空就没有可回顾的东西 —— 这不是"反思结果是 sufficient"，
  // 是"还没到可以反思的时候"。两者必须分开。
  const hasMaterial = (facts.experiences?.length ?? 0) > 0
    || (facts.cognitions?.length ?? 0) > 0
    || (facts.troubles?.length ?? 0) > 0
    || (facts.leads?.length ?? 0) > 0;
  if (!hasMaterial) {
    stats.outcome = 'skipped';
    stats.error = 'no_material';
    recordStage(db, { stage: 'reflect', signal: 'skipped:no_material', value: 0 });
    return stats;
  }

  const prompt = buildReflectionPrompt(facts);

  // ⚠️ **dry-run 只组装材料**：不调模型、不写任何东西。
  //
  // 实测（2026-12-10）：第一版把 dryRun 只用在了 persistReflection 上，
  // 于是 `--dry-run` **照样调了模型、照样写了 stage_event 和 research_trail** ——
  // 而 CLI 的帮助写的是"只组装材料，不调模型"。
  //
  // 这不只是浪费钱：dry-run 的用途是**在真实材料上看看会发生什么**，
  // 如果它自己就写库，那"看看"这个动作本身会污染库。
  if (dryRun) {
    stats.outcome = 'dry_run';
    stats.materialChars = prompt.length;
    stats.material = {
      experiences: facts.experiences?.length ?? 0,
      cognitions: facts.cognitions?.length ?? 0,
      troubles: facts.troubles?.length ?? 0,
      leads: facts.leads?.length ?? 0,
      compare: facts.compare?.length ?? 0,
      opportunity: facts.opportunity?.id ?? null,
    };
    return stats;
  }

  let raw;
  try {
    stats.calls = 1;
    const res = await completeFn(prompt, useCfg, {
      system: '你是一个在长期工作中积累了大量认知的 Agent，正在做一次全局回顾。'
        + 'Reply with ONE JSON object, nothing else.',
      temperature: 0.7,
    });
    raw = typeof res === 'string' ? res : String(res?.text ?? '');
  } catch (error) {
    if (isContentBlocked(error)) {
      stats.error = 'provider_blocked';
      stats.outcome = 'provider_blocked';
      recordStage(db, { stage: 'reflect', signal: 'provider_blocked', value: 0 });
      return stats;
    }
    stats.error = error instanceof LlmError ? error.message : String(error?.message ?? error);
    stats.outcome = 'error';
    recordStage(db, { stage: 'reflect', signal: 'error', value: 0 });
    return stats;
  }

  const parsed = parseReflection(raw);
  if (!parsed.ok) {
    stats.error = `parse:${parsed.error}`;
    stats.outcome = 'parse_error';
    recordTrail(db, {
      seed_kind: 'reflect', seed_ref: 'periodic',
      conclusion: 'parse_error', note: clip(raw, 900),
    });
    recordStage(db, { stage: 'reflect', signal: 'parse_error', value: 0 });
    return stats;
  }

  const reflection = parsed.reflection;
  stats.outcome = reflection.outcome;
  stats.problems = validateReflection(reflection);

  if (stats.problems.length) {
    // 校验没过 ⇒ **不落库任何东西**（半条结论比没有结论更糟）。
    //
    // ⚠️ 2026-12-10（用户审阅 §5-5）：**outcome 必须改成 invalid**。
    //
    // 原来 `stats.outcome` 还是模型说的那个（reconstruct/gap/…）⇒
    // CLI 的"invalid 不算完成"排除**永远不触发** ⇒ 一次没通过校验的反思
    // 被当成完成 ⇒ 间隔推进了 ⇒ 反思机会被标记成已处理 ⇒ 下周不再试。
    stats.outcome = 'invalid';
    stats.error = `invalid:${reflection.outcome}`;
    recordTrail(db, {
      seed_kind: 'reflect', seed_ref: 'periodic',
      conclusion: `invalid:${reflection.outcome}`,
      note: clip(`${stats.problems.join('; ')} :: ${raw}`, 900),
    });
    recordStage(db, { stage: 'reflect', signal: 'invalid', value: 0 });
    return stats;
  }

  if (!dryRun) {
    const persisted = persistReflection(db, reflection, {
      machine_id: opts.machine_id ?? null,
      // ⚠️ 归属项目 —— 见上面 owningProject 的说明。
      project: owningProject,
    });
    stats.cognition_id = persisted.cognition_id;
    stats.note_id = persisted.note_id;
    stats.action = persisted.action;
  }

  // ── 与开放式认知重构研究循环连接（用户 2026-12-10 审阅第 3 条）──────
  //
  // 反思负责**发现**值得重新认识的问题；重构负责**深入研究**这个问题。
  //
  // 为什么需要这一层：原来的 `reconstruct` outcome 是"单次判断直接提出
  // 一个框架并落库"——那不是重构，是**一次猜测**。而我们已经有一个允许多轮
  // 自主查询、联想、质疑、修订的 `researchReconstruction()` 模块
  // （用 reconstruct provider，默�� llmapi/gemini-4-neon）。
  //
  // ⚠️ **模型自行决定是否继续探索**（用户明确要求）：
  // 如果一次反思就产生了很有价值的认识，没有必要强制再跑多轮研究。
  // 所以由**模型自己**在反思结论里说"需要进一步研究"才启动研究循环。
  if (!dryRun && reflection.outcome === 'reconstruct' && reflection.needs_research !== false) {
    stats.reconstruction = await runReconstructionResearch(db, cfg, {
      facts,
      reflection,
      machine_id: opts.machine_id ?? null,
      project: owningProject,
      // ⚠️ 线索 id —— 研究成功后要把这条线索标记为 merged（见下面）。
      clueId: stats.note_id ?? null,
      completeFn: opts.reconstructCompleteFn,
    });
  }

  // 留痕：这次反思问了什么、看到什么、得出什么结论。
  recordTrail(db, {
    seed_kind: 'reflect', seed_ref: 'periodic',
    question: clip(reflection.reason, 300),
    conclusion: reflection.outcome,
    cognition_id: stats.cognition_id,
    note: clip(JSON.stringify(reflection), 1200),
  });

  return stats;
}

/** 组装反思提示词。 */
export function buildReflectionPrompt(facts) {
  const fmt = (items, limit = 12) => {
    if (!items || !items.length) return '（无）';
    return items.slice(0, limit).map((x) => '- ' + JSON.stringify(x)).join('\n');
  };
  return REFLECTION_PROMPT
    .replace('{opportunity}', facts.opportunity
      ? `- ${JSON.stringify(facts.opportunity)}`
      : '（无 —— 这是低频周期回顾，没有特定触发事件）')
    .replace('{experiences}', fmt(facts.experiences))
    .replace('{cognitions}', fmt(facts.cognitions))
    .replace('{troubles}', fmt(facts.troubles))
    .replace('{leads}', fmt(facts.leads))
    .replace('{compare}', fmt(facts.compare));
}

/**
 * 反思 → 开放式认知重构研究循环（用户 2026-12-10 审阅第 3 条）。
 *
 * ## 分工
 *
 *   反思（reflect）  →  **发现**值得重新认识的问题
 *   重构（reconstruct）→ **深入研究**这个问题（多轮自主查询、联想、质疑、修订）
 *
 * 原来 `reconstruct` outcome 是"单次判断直接提出一个框架并落库" ——
 * 那不是重构，是**一次猜测**。现在它进 `researchReconstruction()`：
 * 那个模块允许模型用只读工具（ep.search / cog.search / sess.digest …）
 * 查证、找反例、确认借用结构的适用边界，最后才提出框架。
 *
 * ## 模型自行决定（用户明确要求）
 *
 * 反思结论里带 `needs_research: false` ⇒ **不启动**研究循环。
 * 一次反思就产生了很有价值的认识时，没有必要强制再跑多轮。
 *
 * ## 落库
 *
 * 研究循环的提案走 `persistFramework` —— 与认知重构模块同一套判据：
 * 缺 `new_question` / `how_to_check` 就不算框架，**只能是 candidate**。
 *
 * @returns {Promise<object>} 研究循环的统计 + 提案
 */
export async function runReconstructionResearch(db, cfg, {
  facts, reflection, machine_id = null, project = null, clueId = null, completeFn = null,
} = {}) {
  // ⚠️ `project` 在这里已经是**归属项目**（调用方 runReflection 传的是
  //    owningProject：焦点项目优先）。不要再从 opts 另算。
  const { researchReconstruction, persistFramework, validateProposal } = await import('./reconstruct.mjs');
  const stats = {
    ran: false, provider: null, degraded: false, calls: 0, toolCalls: 0,
    proposal: null, problems: [], error: null, cognition_id: null,
  };

  // 重构模块用的是自己的材料组装器 —— 但**实践经历要用我们加载的**，
  // 否则它又会回到"只有失败"的材料里（那正是这次要修的问题）。
  const reconFacts = {
    ...facts,
    experiences: facts.experiences ?? [],
    // ⚠️ 2026-12-10（用户审阅 §5-2）：**继承反思的研究意图**。
    //
    // 原来只继承材料 ⇒ 深度研究是"重新审视一遍材料"，而不是
    // "继续深入反思阶段已经发现的那个问题"。
    //
    // 继承什么：反思认出的**现实问题**、**初步方向**、**借自哪里**、
    // **要检验的新问题**、以及**初步认识**。
    //
    // 为什么关键：重构模块的提示词第一段就是"现在有一个关键问题要你判断" ——
    // 如果那个问题是空的，模型只能自己再找一个，于是它可能找到**另一个**问题，
    // 产出与反思结论无关的框架。
    // 继承什么：反思认出的**现实问题**、**初步方向**、**借自哪里**、
    // **要检验的新问题**、以及**初步认识**。
    //
    // 为什么关键：重构模块的提示词第一段就是"现在有一个关键问题要你判断" ——
    // 如果那个问题是空的，模型只能自己再找一个，于是它可能找到**另一个**问题，
    // 产出与反思结论无关的框架。
    intent: {
      trouble: String(reflection.trouble ?? reflection.question ?? reflection.reason ?? '').slice(0, 300),
      direction: String(reflection.direction ?? reflection.content ?? '').slice(0, 400),
      borrowed_from: String(reflection.borrowed_from ?? '').slice(0, 200),
      new_question: String(reflection.new_question ?? '').slice(0, 300),
      how_to_check: String(reflection.how_to_check ?? '').slice(0, 200),
      reason: String(reflection.reason ?? '').slice(0, 300),
      evidence: (reflection.evidence ?? []).map(String).slice(0, 8),
    },
  };

  let res;
  try {
    res = await researchReconstruction(db, cfg, reconFacts, {
      ...(completeFn ? { completeFn } : {}),
    });
  } catch (error) {
    stats.error = error?.message ?? String(error);
    recordStage(db, { stage: 'reflect', signal: 'reconstruct:error', value: 0 });
    return stats;
  }

  stats.ran = true;
  stats.provider = res.provider;
  stats.degraded = res.degraded;
  stats.calls = res.calls;
  stats.toolCalls = res.toolCalls;
  stats.proposal = res.proposal;
  stats.problems = res.problems ?? [];

  if (!res.proposal) {
    // 研究循环没有产出提案（"不需要改变"也是一个合法答案）。
    recordStage(db, { stage: 'reflect', signal: 'reconstruct:no_proposal', value: 0 });
    return stats;
  }

  const problems = validateProposal(res.proposal);
  if (problems.length) {
    stats.problems = problems;
    recordStage(db, { stage: 'reflect', signal: 'reconstruct:invalid', value: 0 });
    return stats;
  }

  // 落库：走认知重构模块的 persistFramework（同一套判据：只能是 candidate）。
  //
  // ⚠️ 2026-12-10（用户审阅 §5-3）：**证据 = 研究实际查到的 + 反思层的**。
  // 原来只传反思的证据（那是二手摘要），研究查到的 episode id 全丢了。
  const persisted = persistFramework(db, res.proposal, {
    machine_id,
    project,
    scope: project ? 'project' : 'machine',
    evidenceRefs: [
      ...(res.foundEvidence ?? []),
      ...(reflection.evidence ?? []).map(String),
    ].slice(0, 12),
  });
  stats.cognition_id = persisted.id ?? null;

  // ⚠️ 2026-12-10（用户评审第 6 条第二点）：**线索与研究产出要关联**。
  //
  // 重构路径先存了一条线索（"要检验的新问题"），研究成功后产出了框架 ——
  // 但那条线索一直停在 `pending` ⇒ 之后的普通 Researcher 会**重复研究同一个问题**。
  //
  // 普通 research 路径早就做了（learner/research.mjs: `updateNoteStatus(..., 'merged',
  // { merged_into: res.cognition_id })`），重构路径漏了。
  //
  // ⇒ 这里补上：研究成功 ⇒ 线索标记 merged + merged_into 指向框架。
  if (clueId && stats.cognition_id) {
    try {
      updateNoteStatus(db, clueId, 'merged', { merged_into: stats.cognition_id });
    } catch { /* 状态推进失败不影响研究结果 */ }
  }
  recordStage(db, {
    cognition_id: stats.cognition_id,
    stage: 'reflect',
    signal: `reconstruct:${persisted.action}`,
    value: 0,
  });
  // 留痕：研究循环的提问与结论（可追溯"这个框架是怎么来的"）。
  recordTrail(db, {
    seed_kind: 'reflect', seed_ref: 'reconstruct',
    question: clip(reflection.reason ?? reflection.direction ?? '', 300),
    conclusion: 'reconstruct_proposal',
    cognition_id: stats.cognition_id,
    note: clip(JSON.stringify(res.proposal), 1200),
  });
  return stats;
}

export { listNotes, noteCounts, updateNoteStatus };
