import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, upsertEpisode, insertCognition, ensureEpisodeIndex } from '../store/db.mjs';
import { clusterCognition, buildTopicSeed, proposeTopicGroups } from '../learner/topics.mjs';
import { researchSeed } from '../learner/research.mjs';

const mk = () => openStore(join(mkdtempSync(join(tmpdir(), 'dshl-topics-')), 'learning.db'));
const M = 'm1';

function ep(id, project, session = `s_${id}`) {
  return {
    episode_id: `${session}#t1`, session_id: session, machine_id: M, project,
    started_at: Date.now() - 60_000, ended_at: Date.now(), objective: 'run the test suite before committing',
    result: 'all green', attempts: JSON.stringify([{ seq: 1, name: 'bash', args: 'pytest -q', isError: false }]),
    outcome: 'ok', evidence_refs: '[]', raw_bytes: 1,
  };
}

function cog(n, { content, project, evidence, kind = 'procedure', status = 'active', machine = M }) {
  return {
    id: `cog_${n}`, kind, scope: 'project', machine_id: machine, project,
    content, evidence_refs: JSON.stringify(evidence), status, confidence: 0.8,
  };
}

test('clustering groups similar claims and ignores env_facts', () => {
  const db = mk();
  insertCognition(db, cog(1, { content: '提交前先跑完整测试套件，全绿才提交改动', project: 'a', evidence: ['s1:1'] }));
  insertCognition(db, cog(2, { content: '提交改动前先跑完整测试套件，全绿再提交', project: 'a', evidence: ['s2:1'] }));
  insertCognition(db, cog(3, { content: '完全不同的东西：网盘上传清单用制表符分隔', project: 'a', evidence: ['s3:1'] }));
  insertCognition(db, cog(4, { content: '项目根目录在 /x/y/z，配置在 config/a.yaml', kind: 'env_fact', project: 'a', evidence: ['s4:1'] }));

  const clusters = clusterCognition(db, { machine_id: M, threshold: 0.3 });
  const sizes = clusters.map((c) => c.members.length).sort((x, y) => y - x);
  assert.ok(sizes[0] >= 2, `expected a 2+ cluster, got ${sizes}`);
  const all = clusters.flatMap((c) => c.members.map((m) => m.id));
  assert.ok(!all.includes('cog_4'), 'env_fact rows must not enter topic clustering');
});

test('clustering is deterministic — same input, same clusters', () => {
  const db = mk();
  insertCognition(db, cog(1, { content: '提交前先跑测试，全绿才提交', project: 'a', evidence: ['s1:1'] }));
  insertCognition(db, cog(2, { content: '提交前先跑测试套件，全绿再提交', project: 'a', evidence: ['s2:1'] }));
  const a = clusterCognition(db, { machine_id: M, threshold: 0.3 }).map((c) => c.members.map((m) => m.id));
  const b = clusterCognition(db, { machine_id: M, threshold: 0.3 }).map((c) => c.members.map((m) => m.id));
  assert.deepEqual(a, b);
});

test('a topic seed carries the claims and looks for instances in OTHER projects', () => {
  const db = mk();
  upsertEpisode(db, ep('e1', 'projectA'));
  upsertEpisode(db, ep('e2', 'projectB'));
  ensureEpisodeIndex(db);
  insertCognition(db, cog(1, { content: '提交前先跑完整测试套件再提交', project: 'projectA', evidence: ['s_e1:1'] }));
  insertCognition(db, cog(2, { content: '提交改动前先跑完整测试套件', project: 'projectA', evidence: ['s_e1:1'] }));

  const [cluster] = clusterCognition(db, { machine_id: M, threshold: 0.3 });
  const seed = buildTopicSeed(db, cluster);
  assert.equal(seed.kind, 'topic');
  assert.match(seed.text, /CLAIMS IN THIS CLUSTER/);
  assert.match(seed.text, /PROJECTS ALREADY COVERED: projectA/);
  assert.match(seed.text, /CANDIDATE INSTANCES FROM OTHER PROJECTS/);
  // Lexical recall may find nothing across wording; the seed must still name the other
  // projects so the model can search them itself.
  assert.match(seed.text, /OTHER PROJECTS ON THIS MACHINE.*projectB/);
});

test('the model proposes groups; malformed ids are dropped', async () => {
  const db = mk();
  insertCognition(db, cog(1, { content: '提交前先跑测试', project: 'a', evidence: ['s1:1'] }));
  insertCognition(db, cog(2, { content: '先跑测试再提交改动', project: 'b', evidence: ['s2:1'] }));
  const groups = await proposeTopicGroups(db, { llm: { models: {} } }, {
    machine_id: M,
    completeFn: async () => ({ text: '{"groups":[{"ids":["cog_1","cog_2","cog_nope"],"practice":"verify before commit"}]}' }),
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.length, 2);
  assert.equal(groups[0].practice, 'verify before commit');
});

test('the topic mapper never fails silently', async () => {
  const db = mk();
  insertCognition(db, cog(1, { content: '提交前先跑测试', project: 'a', evidence: ['s1:1'] }));
  insertCognition(db, cog(2, { content: '先跑测试再提交', project: 'b', evidence: ['s2:1'] }));
  await assert.rejects(
    proposeTopicGroups(db, { llm: { models: {} } }, { machine_id: M, completeFn: async () => { throw new Error('boom'); } }),
    /topic mapper call failed/,
  );
});

test('a topic that really crosses projects becomes an active methodology', async () => {
  const db = mk();
  upsertEpisode(db, ep('e1', 'projectA', 'sA'));
  upsertEpisode(db, ep('e2', 'projectB', 'sB'));
  ensureEpisodeIndex(db);
  insertCognition(db, cog(1, { content: '提交前先跑完整测试套件', project: 'projectA', evidence: ['sA:1'] }));
  insertCognition(db, cog(2, { content: '提交改动前先跑完整测试套件', project: 'projectA', evidence: ['sA:1'] }));

  const [cluster] = clusterCognition(db, { machine_id: M, threshold: 0.3 });
  const seed = buildTopicSeed(db, cluster);
  const cfg = {
    llm: { maxPromptChars: 14_000, models: {}, model: 'm' },
    researchRounds: 1, researchCallsPerSeed: 4, researchEvidenceChars: 4000,
  };
  const res = await researchSeed(db, cfg, seed, {
    completeFn: async () => ({
      text: JSON.stringify({
        conclude: {
          type: 'METHODOLOGY', kind: 'methodology', confidence: 0.8,
          content: '两个项目都遵循"先跑完整验证再提交"，这是这台机器上一致的收尾纪律。',
          boundary: '仅在项目自带可运行验证时成立', counterexample: '搜过无测试的项目，该纪律无处落地',
          evidence: ['sA:1', 'sB:1'],
        },
      }),
    }),
  });
  const row = db.prepare('SELECT kind, scope, status FROM cognition WHERE id = ?').get(res.cognition_id);
  assert.equal(row.kind, 'methodology');
  assert.equal(row.scope, 'machine', 'a cross-project claim belongs to the machine, not one project');
  assert.equal(row.status, 'active');
});
