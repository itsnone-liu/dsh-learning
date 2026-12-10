/**
 * 分层召回的**竞争**公平性（2026-12-10 自查发现，真实库实测）。
 *
 * ## 现象
 *
 * 处暑真实库（547 条 active）：目标那条（相关性 0.725，cold 层）的
 * `tierAdjusted` = **0.406，全场最高**，却排在选中的三条
 * （hot 0.026 / hot 0.001 / warm 0.090）**之后**。
 *
 * ## 原因
 *
 * 选中是**按层遍历**（hot → warm → cold → archive），每层先到先得，
 * 且 `if (picked.length >= limit) break` 会在 hot/warm 占满后**直接终止遍历**
 * ⇒ cold 层的行**一次都没被看过**。
 *
 * ⚠️ 这与设计意图矛盾（`tiers.mjs` 写着）：
 *   "Cold rows need this much extra relevance to beat a warm/hot row —
 *    **but it is not vetoed**."
 * 实现里 cold **根本没有胜出的机会** —— 那是**否决**。
 *
 * ## 后果
 *
 * **库越大越差**：干扰项越多，hot/warm 层越容易占满 limit，
 * cold 里那条最相关的就被挤掉。实测库从 12 条涨到 112 条，
 * top1 命中率从 9/12 **崩到 0/12**。
 *
 * ## 修法
 *
 * 先扫完所有层收集候选（层预算仍限制"每层收多少"），
 * 再统一按 `tierAdjusted` 排序，最后取 limit。
 * 模型规划的 tier（primary）仍有优先权。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openStore, insertCognition } from '../store/db.mjs';
import { recall } from '../recall/recall.mjs';

function fixture() {
  return openStore(':memory:', { readonly: false });
}

function add(db, id, kind, content, { machine_id = 'm1', confidence = 0.8 } = {}) {
  insertCognition(db, {
    id, kind, scope: 'machine', machine_id, project: null,
    content, evidence_refs: '[]', confidence, status: 'active',
  });
}

/** 造一条"用了很多次"（hot）和一条"没用过"（cold）的认知。 */
function addWithUsage(db, id, kind, content, { used = 0, injected = 0, confidence = 0.8 } = {}) {
  add(db, id, kind, content, { confidence });
  db.prepare(
    'UPDATE cognition SET used_count=?, injected_count=?, last_used_at=?, last_injected_at=? WHERE id=?',
  ).run(used, injected, Date.now() - 1000, Date.now() - 1000, id);
}

test('cold 层里最相关的认知，能胜过 hot/warm 层里不相关的', () => {
  const db = fixture();
  // hot：被用过很多次，但**内容不匹配**
  addWithUsage(db, 'h1', 'env_fact', '课件工程路径 /root/ws/courseware 部署在南京机房', { used: 20, injected: 30 });
  addWithUsage(db, 'h2', 'env_fact', '数据库端口 5433 监听在 127.0.0.1', { used: 15, injected: 25 });
  // cold：没用过，但**内容正是查询的**
  addWithUsage(db, 'c1', 'env_fact', 'compaction 失败是压缩阈值问题不是 maxTokens 太小', { used: 0, injected: 0 });

  const out = recall(db, {
    query: 'compaction 失败 压缩阈值 maxTokens',
    machine_id: 'm1', limit: 3, maxChars: 100000,
  });
  const ids = out.picked.map((p) => p.id);
  assert.ok(ids.includes('c1'),
    `cold 层里那条最相关的必须能进选中，实际选中 ${ids.join(',')}`);
  assert.equal(ids[0], 'c1', '相关性最高的那条应当领衔');
  db.close();
});

test('**库变大不再损害召回质量**（修前：库从 12 涨到 112，top1 从 9/12 崩到 0/12）', () => {
  const db = fixture();
  // 一条真正相关的
  addWithUsage(db, 'target', 'env_fact', 'compaction 失败是压缩阈值问题不是 maxTokens 太小', { used: 0 });

  const probe = (n) => {
    for (let i = 0; i < n; i += 1) {
      addWithUsage(db, `f${i}`, 'env_fact', `无关的干扰项 ${i} 路径 /var/data/${i} 端口 ${9000 + i}`, {
        used: 10, injected: 20,
      });
    }
    const out = recall(db, {
      query: 'compaction 失败 压缩阈值 maxTokens',
      machine_id: 'm1', limit: 3, maxChars: 100000,
    });
    const ids = out.picked.map((p) => p.id);
    return { first: ids[0], inTop3: ids.includes('target'), ids };
  };

  const small = probe(0);
  assert.equal(small.first, 'target', '库小的时候它就该排第一');

  const big = probe(100);
  assert.equal(big.first, 'target',
    `库变大后它仍应排第一（实际 ${big.ids.join(',')}）`);
  assert.ok(big.inTop3);
  db.close();
});

test('模型规划的 tier 仍有优先权（规划 archive ⇒ archive 领衔）', () => {
  const db = fixture();
  add(db, 'f1', 'env_fact', '课件工程路径 /root/ws/courseware', { confidence: 0.9 });
  add(db, 'i1', 'insight', '抽象洞察：排查压缩问题先确认当前模型', { confidence: 0.6 });
  const out = recall(db, {
    query: '课件工程 路径', machine_id: 'm1', limit: 5, maxChars: 1200,
    plan: { tier: 'archive', chars: 1200 },
  });
  assert.ok(out.picked[0], 'something must be picked');
  assert.equal(out.picked[0].tier, 'archive', 'the planned tier leads');
  db.close();
});

test('层预算仍然有效（每层不能超自己的字符份额）', () => {
  const db = fixture();
  for (let i = 0; i < 30; i += 1) {
    addWithUsage(db, `h${i}`, 'env_fact', `热的条目 ${i} 内容 ${'x'.repeat(80)}`, { used: 20, injected: 30 });
  }
  for (let i = 0; i < 30; i += 1) {
    addWithUsage(db, `c${i}`, 'env_fact', `冷的条目 ${i} 内容 ${'y'.repeat(80)}`, { used: 0, injected: 0 });
  }
  const out = recall(db, {
    query: '条目 内容', machine_id: 'm1', limit: 20, maxChars: 1000,
  });
  // 非 archive 总预算 = maxChars - archive 预留
  assert.ok(out.chars <= 1000, `注入字符不该超预算，实际 ${out.chars}`);
  db.close();
});
