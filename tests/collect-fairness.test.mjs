/**
 * 采集的公平调度（2026-12-10 芒种实测发现的饿死问题）。
 *
 * ## 问题
 *
 * 采集有配额（默认 40 个会话/轮）。候选按 mtime 排序时，
 * **某个入口会被饿死**：
 *
 *   芒种有 469 个会话文件：439 个来自 `--D-AI-Teaching-Assistant--`，
 *   22 个来自 `--D-AI-Teaching-Assistant-groups-g1--`，
 *   7 个来自 `--C-cygwin64-home-pc--`（**headless / web / grok 入口**）。
 *
 *   无论按 mtime 升序还是降序，那 7 个都可能排不进前 40
 *   ⇒ **那些入口的经历永远进不了反思材料**。
 *
 * ## 修法
 *
 * 按来源目录**轮转**：每个目录轮流出一个。
 *
 * ## 断言
 *
 *   1. 轮转后，任何目录都在前 N 个里出现（N = 目录数）
 *   2. 轮转不丢文件（总数不变）
 *   3. 目录内仍按 mtime 升序（最老的先补）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { roundRobinByDir } from '../collector/collect.mjs';

test('轮转：每个来源目录在前 N 个里都出现（不被大目录挤掉）', () => {
  const dirs = {
    '--D-AI-Teaching-Assistant--': 439,
    '--D-AI-Teaching-Assistant-groups-g1--': 22,
    '--C-cygwin64-home-pc--': 7,
  };
  const files = [];
  let t = 1_700_000_000_000;
  for (const [dir, n] of Object.entries(dirs)) {
    for (let i = 0; i < n; i += 1) {
      t += 1000;
      files.push({ path: `${dir}\\session-s${i}\\session.v4.jsonl.zstd`, mtime: t });
    }
  }
  const out = roundRobinByDir(files);
  assert.equal(out.length, files.length, '不能丢文件');

  const firstN = out.slice(0, Object.keys(dirs).length);
  const seen = new Set(firstN.map((f) => f.path.split(/[\\/]/).slice(0, -2).join('/')));
  assert.equal(seen.size, Object.keys(dirs).length,
    `前 ${Object.keys(dirs).length} 个应该覆盖所有目录，实际 ${seen.size}`);
});

test('轮转：配额很小（3）时，小目录也能拿到位置', () => {
  const files = [
    { path: '--D-big--\\session-a\\session.v4.jsonl.zstd', mtime: 3 },
    { path: '--D-big--\\session-b\\session.v4.jsonl.zstd', mtime: 2 },
    { path: '--D-big--\\session-c\\session.v4.jsonl.zstd', mtime: 1 },
    { path: '--D-small--\\session-x\\session.v4.jsonl.zstd', mtime: 4 },
  ];
  const out = roundRobinByDir(files).slice(0, 3);
  const dirs = out.map((f) => f.path.split(/[\\/]/)[0]);
  assert.ok(dirs.includes('--D-small--'),
    `小目录必须能进前 3，实际 ${JSON.stringify(dirs)}`);
});

test('轮转：目录内按 mtime 升序（最老的先补）', () => {
  const files = [
    { path: '--D-x--\\s-new\\f', mtime: 300 },
    { path: '--D-x--\\s-mid\\f', mtime: 200 },
    { path: '--D-x--\\s-old\\f', mtime: 100 },
  ];
  const out = roundRobinByDir(files);
  assert.deepEqual(out.map((f) => f.mtime), [100, 200, 300]);
});

test('轮转：空输入返回空', () => {
  assert.deepEqual(roundRobinByDir([]), []);
});
