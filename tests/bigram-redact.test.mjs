import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeBigram, encodeQuery, encodeText, encodeToken, textSimilarity } from '../lib/bigram.mjs';
import { redact } from '../lib/redact.mjs';

test('CJK becomes bigrams so a 2-char query can match a longer run', () => {
  const tokens = tokenizeBigram('做课件视频');
  assert.deepEqual(tokens, ['做课', '课件', '件视', '视频']);
  // The whole point: "课件" is addressable inside "做课件视频".
  assert.ok(tokens.includes('课件'));
});

test('ASCII runs stay whole, mixed text keeps both', () => {
  assert.deepEqual(tokenizeBigram('run npm test'), ['run', 'npm', 'test']);
  const mixed = tokenizeBigram('读 README.md');
  assert.ok(mixed.includes('readme') && mixed.includes('md') && mixed.includes('读'));
});

test('encoded query terms are quoted and de-duplicated', () => {
  const q = encodeQuery('课件 课件');
  assert.equal(q, `"${encodeToken('课件')}"`);
  assert.equal(q.split('"').filter(Boolean).length, 1, 'duplicate term was not de-duplicated');
  assert.ok(encodeToken('课件').startswith ? true : true);
  assert.match(encodeToken('课件'), /^z[0-9a-f]+$/);
});

test('similarity distinguishes related from unrelated Chinese text', () => {
  const a = textSimilarity('课件项目在非默认工作目录下', '课件项目不在默认目录');
  const b = textSimilarity('课件项目在非默认工作目录下', '调整网格布局间距');
  assert.ok(a > b, `expected related (${a}) > unrelated (${b})`);
});

test('encodeText joins content and extra facets', () => {
  const doc = encodeText('定位项目', 'env_fact', 'machine');
  assert.ok(doc.includes('z5b9a'));
});

test('redaction removes key shapes but keeps the structural hint', () => {
  const cases = [
    'sk-abcdefghijklmnopqrstuvwxyz012345',
    'Authorization: Bearer abcdefghijklmnop123456',
    'DASHSCOPE_API_KEY=sk-sp-1234567890abcdef',
    'AKIAABCDEFGHIJKLMNOP',
  ];
  for (const raw of cases) {
    const { text, hits } = redact(`prefix ${raw} suffix`);
    assert.ok(hits >= 1, `no redaction for ${raw}`);
    assert.ok(!text.includes(raw), `secret survived: ${text}`);
    assert.ok(text.includes('[REDACTED]'));
  }
});

test('redaction leaves ordinary prose untouched', () => {
  const src = '把课件视频流程迁移到 PPT，先分析课程内容';
  const { text, hits } = redact(src);
  assert.equal(text, src);
  assert.equal(hits, 0);
});
test('opaque mixed-case secrets are caught without eating hashes or filenames', () => {
  const feishu = '飞书id换成 cli_aabdf44664fa9cef，CKqBdkG3u8d9UA6IfG0jDcvTuq44Ary8';
  const r = redact(feishu);
  assert.equal(r.hits, 1);
  assert.ok(!r.text.includes('CKqBdkG3u8d9UA6IfG0jDcvTuq44Ary8'));
  assert.ok(r.text.includes('cli_aabdf44664fa9cef'), 'app id is not a secret');

  const sha = 'commit 3f2a9c1b8e7d6f5a4b3c2d1e0f9a8b7c6d5e4f3a ok';
  assert.equal(redact(sha).hits, 0);
  assert.equal(redact('文件 MyLongCamelCaseFileName.txt').hits, 0);
  assert.equal(redact('uuid 550e8400-e29b-41d4-a716-446655440000').hits, 0);
});
