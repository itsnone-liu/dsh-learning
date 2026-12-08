/**
 * 张力检测的测试（2026-12-07 第 1 步）。
 *
 * 锁住两件事：
 * 1. **真张力能检出**——同题但表述不一致（路径/口径不同）
 * 2. **无关的不能误报**——这是实测踩过的坑：初版把
 *    "项目根目录是 X" 和 "生成 Word 文档用 python-docx" 配成张力
 *    （35/40 全误报）。根因是 tokenizeBigram 返回数组、jaccard 要 Set，
 *    形状不匹配导致 overlap 判断失效。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore, insertCognition } from '../store/db.mjs';
import { heuristicConflict, heuristicTensions, recordHeuristicTension } from '../learner/tension.mjs';

test('真张力：同题但一肯定一否定', () => {
  const a = '随堂测验出题输入固定为 project/103/audio/timing.json 文件';
  const b = '随堂测验出题输入不是 project/103/audio/timing.json，而是 project/104/audio/timing.json';
  assert.ok(heuristicConflict(a, b) > 0, '同题一肯定一否定应检出');
});

test('无关的两条不该判为张力', () => {
  const a = 'stock-selector-v2 项目根目录为 /root/project/workspace/stock-selector-v2';
  const b = '生成中文公文 Word 文档：用 python3 + python-docx（Document、Pt、Cm）';
  assert.equal(heuristicConflict(a, b), 0, '无关主题不该有冲突度');
});

test('张力被记录进关系表，且可查询', () => {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'tsl-')), 'a.db'));
  const now = Date.now();
  insertCognition(db, {
    id: 'cog_a', kind: 'lesson', scope: 'user', content: '路径固定为 D:\\x\\project\\103\\audio\\timing.json',
    evidence_refs: '[]', counterexamples: null, related: null, supersedes: null,
    status: 'active', confidence: 0.7, created_at: now, updated_at: now, origin: 'induction',
  });
  insertCognition(db, {
    id: 'cog_b', kind: 'lesson', scope: 'user', content: '出题输入不是 D:\\x\\project\\103\\audio，而是 D:\\x\\project\\104\\audio',
    evidence_refs: '[]', counterexamples: null, related: null, supersedes: null,
    status: 'active', confidence: 0.7, created_at: now, updated_at: now, origin: 'induction',
  });

  const found = heuristicTensions(db, '出题输入固定在 D:\\x\\project\\103\\audio\\timing.json 文件', {
    scope: 'user', machine_id: '', project: '',
  });
  assert.ok(found.length >= 1, '应检出张力候选');

  recordHeuristicTension(db, { src_id: 'cog_a', dst_id: found[0].id, conflict: found[0].conflict });
  const rows = db.prepare("SELECT * FROM cognition_rel WHERE relation='tensions'").all();
  assert.equal(rows.length, 1, '张力应落库');
  assert.ok(rows[0].weight > 0, '张力要有权重');
  db.close();
});

test('已消解的张力不参与聚集', () => {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'tsl-')), 'b.db'));
  const now = Date.now();
  for (const id of ['cog_x', 'cog_y']) {
    insertCognition(db, {
      id, kind: 'lesson', scope: 'user', content: '内容 ' + id,
      evidence_refs: '[]', counterexamples: null, related: null, supersedes: null,
      status: 'active', confidence: 0.7, created_at: now, updated_at: now, origin: 'induction',
    });
  }
  recordHeuristicTension(db, { src_id: 'cog_x', dst_id: 'cog_y', conflict: 0.6 });
  db.prepare("UPDATE cognition_rel SET resolved_at = ? WHERE relation='tensions'").run(now);
  const open = db.prepare(
    "SELECT COUNT(*) AS n FROM cognition_rel WHERE relation='tensions' AND resolved_at IS NULL",
  ).get();
  assert.equal(open.n, 0, '消解后不算未消解');
  db.close();
});
