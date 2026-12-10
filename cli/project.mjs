#!/usr/bin/env node
/**
 * CLI: 项目身份与别名（方案 §5-4 的"明确的项目身份及别名映射"）。
 *
 *   node cli/project.mjs alias <machine> <alias> <canonical>
 *   node cli/project.mjs list [--machine M]
 *
 * ## 为什么需要它
 *
 * 项目名在不同地方写得不一样：事件里 Agent 写「g1-textbook」，
 * 库里 episode.project 是「g1」（目录 basename）。
 *
 * 原来的解法是**字符串包含匹配** —— 能对上，但也会把
 * 「foo」和「foobar」互认（可能是完全不同的项目）。
 *
 * ⇒ 改成**显式登记**：别名 → 规范名。查不到就原样返回并标记为"未登记"。
 */
import { config } from '../config.mjs';
import { openStore, registerProjectAlias, resolveProject, listProjectAliases } from '../store/db.mjs';
import { machineId } from '../collector/collect.mjs';

const argv = process.argv.slice(2);

// ⚠️ 位置参数解析：**不能**直接把 argv[1..] 当位置参数 ——
// flag 的**值**也会被当成位置参数（`alias --machine M g1-textbook g1`
// ⇒ alias="M"、canonical="g1-textbook"）。跳过吃值的 flag 及其值。
const VALUE_FLAGS = new Set(['machine']);
const positionals = [];
{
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
const cmd = positionals[0] ?? 'list';

function arg(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const db = openStore(config.dbPath);

try {
  if (cmd === 'alias') {
    const machine = String(arg('machine', '') || machineId());
    const alias = String(positionals[1] ?? '').trim();
    const canonical = String(positionals[2] ?? '').trim();
    if (!alias || !canonical) {
      console.log(JSON.stringify({ ok: false, error: '用法: project.mjs alias <machine> <alias> <canonical>' }));
      process.exit(2);
    }
    const res = registerProjectAlias(db, { machine_id: machine, alias, canonical });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  } else if (cmd === 'resolve') {
    const machine = String(arg('machine', '') || machineId());
    const name = String(positionals[1] ?? '').trim();
    console.log(JSON.stringify({
      ok: true, machine, name, ...resolveProject(db, machine, name),
    }, null, 2));
  } else {
    const machine = arg('machine', null);
    const rows = listProjectAliases(db, typeof machine === 'string' ? machine : null);
    console.log(JSON.stringify({ ok: true, total: rows.length, aliases: rows }, null, 2));
  }
} finally {
  db.close();
}
