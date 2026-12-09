#!/usr/bin/env node
/**
 * CLI: 统一的认知查询入口（`memory.search` / `memory.get` 的进程侧实现）。
 *
 *   node cli/memory.mjs search <query> [--limit N] [--chars N] [--kind k1,k2]
 *                                     [--machine M] [--project P]
 *                                     [--include-inactive] [--json]
 *   node cli/memory.mjs get <id> [--chars N] [--relations] [--json]
 *
 * ## 为什么要有它（而不是复用 cli/recall.mjs）
 *
 * `recall.mjs` 是**注入**用的：它做分层配比、模型层规划、字符预算分配，
 * 目标是"这一回合给模型哪几条"。而 Agent **主动查询**时语义不同：
 *   - 它已经明确表达了查询意图 ⇒ 不需要再跑一次规划模型（§3.4）
 *   - 它要的是"按相关性排序的结果 + 稳定 ID"，需要细节时再用 get 展开
 *   - 它可能想吃候选认知/反例/旧版本（研究场景），但必须看到状态标识
 *
 * 两者共用 `searchCognition`（§3.4 要求的同一个入口），只是默认策略不同。
 *
 * ## 共同约束
 *
 * 作用域由调用方（Runtime）给定，**命令行参数不能自行扩大访问权限**
 * （§3.3 约束 2）—— 这里只做过滤，不做提权。
 */
import { config } from '../config.mjs';
import {
  openStore, searchCognition, getCognition, cognitionNeighbors, scopeVisible, decideAccess,
} from '../store/db.mjs';
import { machineId } from '../collector/collect.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const has = (name) => process.argv.includes(`--${name}`);

const KNOWN_KINDS = ['env_fact', 'lesson', 'procedure', 'preference', 'insight', 'methodology', 'framework'];

/** 截断到 maxChars，并明确告知被截断了（不要假装内容完整）。 */
function clip(text, maxChars) {
  const s = String(text ?? '');
  if (maxChars <= 0 || s.length <= maxChars) return { text: s, truncated: false };
  return { text: `${s.slice(0, maxChars)}…`, truncated: true };
}

function fail(message, code = 2) {
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(code);
}

/**
 * 取位置参数（子命令 + 它的参数）。
 *
 * ⚠️ 不能简单 `filter(a => !a.startsWith('--'))` —— 那样会把 flag 的**值**
 * 也当成位置参数（实测：query 变成了 "dsh-learning 仓库路径 RainYun-... stock-selector-v2 300"）。
 * 这里按"哪些 flag 吃值"逐个跳过。
 */
const VALUE_FLAGS = new Set(['limit', 'chars', 'kind', 'machine', 'project']);
const positionals = [];
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const name = tok.slice(2);
      if (!name.includes('=') && VALUE_FLAGS.has(name)) i += 1;  // 跳过它的值
      continue;
    }
    positionals.push(tok);
  }
}
const [cmd, ...rest] = positionals;

if (!cmd) fail('用法: memory.mjs search <query> | get <id>');

const db = openStore(config.dbPath);
const machine = String(arg('machine', machineId()) || machineId());
const project = arg('project', null);
const maxChars = Number(arg('chars', 800));

try {
  if (cmd === 'search') {
    const query = rest.join(' ').trim();
    if (!query) fail('search 需要一个 query');

    // 默认只给 active；研究/审计可以放宽，但状态标识必须跟着返回。
    const statuses = has('include-inactive')
      ? ['active', 'candidate', 'retired', 'superseded']
      : ['active'];

    // `--kind` 只是**提示性过滤**，默认不按具体/抽象分类（§3.3 约束 1）。
    const kindArg = arg('kind', null);
    const kinds = kindArg ? String(kindArg).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const bad = (kinds ?? []).filter((k) => !KNOWN_KINDS.includes(k));
    if (bad.length) fail(`未知 kind: ${bad.join(', ')}（可选: ${KNOWN_KINDS.join(', ')}）`);

    const limit = Math.max(1, Math.min(20, Number(arg('limit', 8))));
    const rows = searchCognition(db, query, {
      limit, machine_id: machine, project, statuses, kinds,
    });

    let used = 0;
    const items = [];
    let truncatedAny = false;
    for (const row of rows) {
      const remain = maxChars - used;
      if (remain <= 80) break;                    // 再塞就是残句，没价值
      const { text, truncated } = clip(row.content, remain);
      truncatedAny ||= truncated;
      used += text.length;
      items.push({
        id: row.id,
        kind: row.kind,
        status: row.status,
        scope: row.scope,
        confidence: Math.round(Number(row.confidence ?? 0) * 1000) / 1000,
        content: text,
        truncated,
      });
    }

    console.log(JSON.stringify({
      ok: true,
      query,
      scope: { machine, project },
      total: items.length,
      chars: used,
      truncated: truncatedAny,
      // 命中不足时的提示：**没命中不等于没有答案**（§3.4）
      next_hint: items.length === 0
        ? '没有匹配的活跃认知。可以换一种说法再查，或改用工具/外部资料；不要把空结果当成"这类知识不存在"。'
        : (items.length === limit
          ? '结果已截到 limit 条；需要更多或更细的内容，用 memory.get 按 id 展开。'
          : null),
      items,
    }, null, 2));
  } else if (cmd === 'get') {
    const id = String(rest[0] ?? '').trim();
    if (!id) fail('get 需要一个 id');

    const row = getCognition(db, id);
    if (!row) fail(`没有这个 id 的认知: ${id}`, 3);

    // 2026-12-10（用户评审 P1 第 6 条）：**访问权限**与"适用范围"是两件事。
    //
    // 原来这里直接返回完整正文，只附一条"作用域不匹配"的提醒 ——
    // 那不是隔离，只是提醒。现在按 decideAccess 判断：
    //   无权读 ⇒ 只返回元信息（id/kind/scope/status），**不给正文**
    //   有权读 ⇒ 给正文，并单独说明"适不适用于这里"
    const access = decideAccess(row, { machine_id: machine, project });
    if (!access.allowed) {
      console.log(JSON.stringify({
        ok: true,
        denied: true,
        reason: access.reason,
        item: {
          id: row.id,
          kind: row.kind,
          status: row.status,
          scope: row.scope,
          machine_id: row.machine_id ?? null,
          project: row.project ?? null,
          access_level: row.access_level ?? 'open',
        },
        note: '这条认知不在你的可读范围内，因此不返回正文。'
          + '如果确实需要它，那是授权问题，不是检索问题。',
      }, null, 2));
      process.exit(0);
    }

    const { text, truncated } = clip(row.content, maxChars);
    const out = {
      ok: true,
      item: {
        id: row.id,
        kind: row.kind,
        status: row.status,
        scope: row.scope,
        machine_id: row.machine_id ?? null,
        project: row.project ?? null,
        revision: row.revision,
        confidence: Math.round(Number(row.confidence ?? 0) * 1000) / 1000,
        origin: row.origin ?? null,
        content: text,
        truncated,
        counterexamples: row.counterexamples ?? null,
        retired_reason: row.retired_reason ?? null,
        evidence_refs: row.evidence_refs ?? [],
        supersedes: row.supersedes ?? null,
        updated_at: row.updated_at ?? null,
        access_level: row.access_level ?? 'open',
      },
      // **适用范围**（与上面的访问权限分开）：
      scope_visible_here: scopeVisible(row, { machine_id: machine, project }),
      access_reason: access.reason,
      relations: [],
    };

    if (has('relations')) {
      // 关联节点的展开**也必须过访问权限** ——
      // 否则"get 一条可读的 + relations"就能把不可读的邻居顺带拉出来。
      out.relations = cognitionNeighbors(db, id, {
        limit: 12,
        accessCtx: { machine_id: machine, project },
      });
      const deniedCount = out.relations.filter((r) => r.denied).length;
      if (deniedCount) {
        out.relations_note =
          `${deniedCount} 个关联节点不在可读范围内，已隐去正文（只保留 id 与关系）。`;
      }
    }
    if (!out.scope_visible_here) {
      out.note = '这条认知的**适用范围**与当前机器/项目不匹配——'
        + '内容可读，但引用前先确认它是否适用于这里。';
    }
    if (row.status !== 'active') {
      out.note = `${out.note ? `${out.note} ` : ''}状态是 ${row.status}，**不是已成立的事实**，只能作为待验证思路参考。`;
    }

    console.log(JSON.stringify(out, null, 2));
  } else {
    fail(`未知子命令: ${cmd}（只有 search / get）`);
  }
} finally {
  db.close();
}