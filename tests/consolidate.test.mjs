import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, insertCognition } from '../store/db.mjs';
import { proposeMerges, applyMerges } from '../learner/consolidate.mjs';

const mk = () => openStore(join(mkdtempSync(join(tmpdir(), 'dshl-cons-')), 'learning.db'));
const add = (db, n, content, evidence) => insertCognition(db, {
  id: `cog_${n}`, kind: 'procedure', scope: 'project', machine_id: 'm1', project: 'p1',
  content, evidence_refs: JSON.stringify(evidence), status: 'candidate', confidence: 0.7,
});

test('a merge keeps existing rows only and unions their evidence', async () => {
  const db = mk();
  add(db, 1, '出题流程：读 timing json，写 runs/_quiz/<seg>.json，用 pwsh 校验 BOM', ['s1:1']);
  add(db, 2, '出题流程：读取 timing_<seg>.json 后写入 runs/_quiz/<seg>.json，pwsh 查 BOM 再 ConvertFrom-Json', ['s2:3']);
  const { merges } = await proposeMerges(db, { llm: { models: {} } }, {
    machine_id: 'm1', project: 'p1', kind: 'procedure',
    completeFn: async () => ({
      text: JSON.stringify({ merges: [{ keep: 'cog_1', drop: ['cog_2'], content: '出题流程：读 timing_<seg>.json，写 runs/_quiz/<seg>.json，pwsh 查 BOM 后 ConvertFrom-Json 校验', why: 'same procedure' }] }),
    }),
  });
  assert.equal(merges.length, 1);
  const applied = applyMerges(db, merges);
  assert.equal(applied[0].evidence, 2, 'evidence from both rows must be kept');
  const kept = db.prepare('SELECT evidence_refs, revision FROM cognition WHERE id = ?').get('cog_1');
  assert.match(kept.evidence_refs, /s1:1.*s2:3|s2:3.*s1:1/);
  assert.equal(kept.revision, 2);
  const dropped = db.prepare('SELECT status, retired_reason FROM cognition WHERE id = ?').get('cog_2');
  assert.equal(dropped.status, 'retired');
  assert.match(dropped.retired_reason, /merged_into:cog_1/);
});

test('merges that invent text or drop nothing are refused', async () => {
  const db = mk();
  add(db, 1, '流程 A：读配置写报告', ['s1:1']);
  add(db, 2, '流程 B：读配置写报告', ['s2:1']);
  const { merges } = await proposeMerges(db, { llm: { models: {} } }, {
    machine_id: 'm1', project: 'p1', kind: 'procedure',
    completeFn: async () => ({
      text: JSON.stringify({
        merges: [
          { keep: 'cog_1', drop: [], content: 'nothing dropped' },
          { keep: 'cog_1', drop: ['cog_2'], content: '' },
          { keep: 'cog_nope', drop: ['cog_2'], content: '不存在的 keep 行也应该被拒绝' },
        ],
      }),
    }),
  });
  assert.equal(merges.length, 0);
});
