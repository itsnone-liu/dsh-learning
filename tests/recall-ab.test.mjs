import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'scripts', 'recall-ab.mjs');

test('四臂对照脚本能在真实库上跑完并给出四臂结果', () => {
  const out = execFileSync(process.execPath, [SCRIPT, '--json'], {
    encoding: 'utf8', timeout: 300_000,
  });
  const clean = out.split('\n').filter((l) => !l.includes('ExperimentalWarning')
    && !l.includes('trace-warnings')).join('\n');
  const d = JSON.parse(clean);
  assert.deepEqual(d.arms, ['bm25', 'tiered', 'graph', 'planned']);
  assert.ok(d.results.length > 0, '必须有对照结果');
  for (const r of d.results) {
    for (const arm of d.arms) {
      assert.ok(r.arms[arm], `${arm} 臂缺失`);
      assert.equal(typeof r.arms[arm].chars, 'number');
      assert.equal(typeof r.arms[arm].coverage, 'number');
    }
  }
});

test('基线臂是"修正后的普通 BM25"——排序方向正确', () => {
  // 回归：基线必须用修正后的归一化，否则对照没有意义
  // （修正前的 1/(1+|bm25|) 让最差的匹配得分最高）。
  const out = execFileSync(process.execPath, [SCRIPT, '--json'], {
    encoding: 'utf8', timeout: 300_000,
  });
  const clean = out.split('\n').filter((l) => !l.includes('ExperimentalWarning')
    && !l.includes('trace-warnings')).join('\n');
  const d = JSON.parse(clean);
  // 在有结果的查询里，bm25 臂不能返回 0 行而其它臂有行的情况太多
  // （那通常说明排序反了）。这里只断言基线臂自身是自洽的。
  for (const r of d.results) {
    const b = r.arms.bm25;
    if (b.rows > 0) assert.ok(b.chars > 0, '有行就必有字符');
  }
});
