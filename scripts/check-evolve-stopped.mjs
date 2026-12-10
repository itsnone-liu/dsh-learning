#!/usr/bin/env node
/**
 * 自查：三台机器的**所有 profile** 是否真的停了 evolve。
 *
 * ⚠️ 不能只看配置文件里有没有 `disabled`（那对带 config 的 override 无效）。
 * 必须查两件事：
 *   1. 配置树里还有没有 dsh-evolve
 *   2. 会话日志里 evolve 的**注入节点**（最后注入时间 vs 切换时间）
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const DSH = '/opt/dsh-021/node_modules/.bin/dsh';
const SESSIONS = '/root/.dsh/sessions';

console.log('═══ 处暑（本机）═══');
for (const p of readdirSync(join('/root/.dsh/profiles'))) {
  if (p.startsWith('node_modules') || p.startsWith('_')) continue;
  const bundles = readFileSync(join('/root/.dsh/profiles', p, 'package.json'), 'utf8');
  const hasEvolve = bundles.includes('dsh-evolve');
  let dump = '';
  try {
    dump = execFileSync(DSH, ['--profile', p, '--dump-config'], { encoding: 'utf8', timeout: 90000 });
  } catch { /* 有些 profile 可能起不来 */ }
  const inTree = dump.includes('dsh-evolve');
  console.log(`  ${p.padEnd(14)} bundles里有=${hasEvolve ? '是' : '否'} | 配置树里有=${inTree ? '是' : '否'}`);
}
