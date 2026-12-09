#!/usr/bin/env node
/**
 * CLI: 认知线索（方案 §5-2「认知线索的记录」）。
 *
 *   node cli/note.mjs add --question "..." --content "..." [--related a,b]
 *                          [--project P] [--machine M] [--task REF]
 *   node cli/note.mjs list [--limit N] [--status pending,deferred] [--project P] [--machine M]
 *   node cli/note.mjs get <id>
 *   node cli/note.mjs status <id> <status> [--merged-into cog_xxx]
 *
 * ## 为什么是独立的 CLI，而不是 memory.mjs 的一个子命令
 *
 * `cli/memory.mjs` 是**只读**的查询入口（memory.search / memory.get）。
 * 线索是**写**入的，语义、权限面、失败处理都不同：
 *   - 查询失败 ⇒ 模型换个说法再查；
 *   - 写入失败 ⇒ 线索丢了，Agent 那一轮的联想就没了。
 *
 * 混在一个 CLI 里，以后「查询要不要允许写」这个边界会模糊。
 *
 * ## 作用域
 *
 * 作用域**只从调用方给定**：machine/project 来自 Runtime 配置或 CLI 参数，
 * **不能由 Agent 在工具参数里自行扩大**（与 memory 工具同一条约束）。
 *
 * ## 状态
 *
 * 默认写入 `pending`。`merged` / `deferred` / `promoted` 由人或上层流程显式设置。
 */
import { config } from '../config.mjs';
import {
  openStore, insertNote, listNotes, getNote, updateNoteStatus, noteCounts, listRetryableNotes,
} from '../store/db.mjs';
import { machineId } from '../collector/collect.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const has = (name) => process.argv.includes(`--${name}`);

/** 只有这些 flag 吃值——位置参数解析要跳过它们的值（memory.mjs 同款坑）。 */
const VALUE_FLAGS = new Set(['question', 'content', 'related', 'project', 'machine', 'task', 'limit', 'status', 'merged-into']);
const positionals = [];
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const name = tok.slice(2);
      if (!name.includes('=') && VALUE_FLAGS.has(name)) i += 1;
      continue;
    }
    positionals.push(tok);
  }
}

const [cmd, ...rest] = positionals;

function fail(message, code = 2) {
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(code);
}

if (!cmd) {
  fail('用法: note.mjs add | list | retryable | get <id> | status <id> <status>');
}

const db = openStore(config.dbPath);
const machine = String(arg('machine', machineId()) || machineId());
const project = arg('project', null);

try {
  if (cmd === 'add') {
    const question = String(arg('question', '') ?? '').trim();
    const content = String(arg('content', '') ?? '').trim();
    if (!question) fail('add 需要 --question（原始问题）');
    if (!content) fail('add 需要 --content（简述）');
    const relatedRaw = arg('related', '');
    const related = typeof relatedRaw === 'string'
      ? relatedRaw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      : [];

    const res = insertNote(db, {
      machine_id: machine,
      project: project ?? null,
      task_ref: arg('task', null),
      question,
      content,
      related_refs: related,
    });
    console.log(JSON.stringify({
      ok: true,
      action: res.action,
      id: res.id,
      count: res.count ?? 1,
      note: res.action === 'reinforced'
        ? '这条线索之前已经记过——已加强计数，没有新建。'
        : null,
    }, null, 2));
  } else if (cmd === 'list') {
    const limit = Math.max(1, Math.min(50, Number(arg('limit', 10))));
    const statusArg = arg('status', 'pending');
    const statuses = typeof statusArg === 'string'
      ? statusArg.split(',').map((s) => s.trim()).filter(Boolean)
      : ['pending'];
    const rows = listNotes(db, { limit, statuses, machine_id: machine, project });
    console.log(JSON.stringify({
      ok: true,
      scope: { machine, project },
      total: rows.length,
      counts: noteCounts(db),
      items: rows.map((r) => ({
        id: r.id,
        question: r.question,
        content: r.content,
        related_refs: r.related_refs,
        status: r.status,
        defer_reason: r.defer_reason ?? null,
        project: r.project,
        created_at: r.created_at,
        count: r.count ?? 1,
      })),
    }, null, 2));
  } else if (cmd === 'retryable') {
    // 值得再试的暂缓线索（用户评审 P1 第 3 条）。
    //
    // **不按时间复活** —— 只按两种理由：
    //   - 暂缓原因是"没查成"（provider 故障 / 预算耗尽）
    //   - 暂缓之后出现了新的相关经历
    const limit = Math.max(1, Math.min(50, Number(arg('limit', 10))));
    const rows = listRetryableNotes(db, { limit });
    console.log(JSON.stringify({
      ok: true,
      total: rows.length,
      items: rows.map((r) => ({
        id: r.id,
        question: r.question,
        status: r.status,
        defer_reason: r.defer_reason ?? null,
        retry_reason: r.retry_reason,
        new_material: r.new_material,
        related_refs: r.related_refs,
        deferred_at: r.deferred_at,
      })),
    }, null, 2));
  } else if (cmd === 'get') {
    const id = String(rest[0] ?? '').trim();
    if (!id) fail('get 需要一个 id');
    const row = getNote(db, id);
    if (!row) fail(`没有这个 id 的线索: ${id}`, 3);
    console.log(JSON.stringify({ ok: true, item: row }, null, 2));
  } else if (cmd === 'status') {
    const id = String(rest[0] ?? '').trim();
    const status = String(rest[1] ?? '').trim();
    if (!id || !status) fail('status 需要 <id> <status>');
    const mergedInto = arg('merged-into', null);
    const res = updateNoteStatus(db, id, status, {
      merged_into: typeof mergedInto === 'string' ? mergedInto : null,
    });
    if (res.action === 'not_found') fail(`没有这个 id 的线索: ${id}`, 3);
    console.log(JSON.stringify({ ok: res.action !== 'refused', ...res }, null, 2));
  } else {
    fail(`未知子命令: ${cmd}（只有 add / list / get / status）`);
  }
} finally {
  db.close();
}
