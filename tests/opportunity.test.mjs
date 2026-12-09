/**
 * 反思机会事件（方案 §6.3）的测试。
 *
 * ## 守的是什么
 *
 * 1. **事件提供机会，而非强制重构**（§6.1）。机会进队列，不自动触发反思。
 * 2. **重复通知合并**（§6.3）："同一阶段、同一瓶颈的重复通知应合并；
 *    只有新的实践、结果或认知材料出现时才重新考虑。
 *    不要将未变化的难题每天重复提交给模型。"
 * 3. **判定不由程序做**（§6.2）：程序只记录状态转换及证据，
 *    不根据文件数量、对话长度、关键词或失败次数宣布"项目完成"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../store/db.mjs';
import {
  recordOpportunity, listOpportunities, updateOpportunityStatus,
  opportunityCounts, OPPORTUNITY_TYPES,
} from '../store/opportunity.mjs';

function fixture() {
  return openStore(':memory:', { readonly: false });
}

// ── 记录 ──────────────────────────────────────────────────────────

test('记录一次机会：类型必须合法', () => {
  const db = fixture();
  assert.throws(
    () => recordOpportunity(db, { type: 'random', summary: 'x' }),
    /未知反思机会类型/,
  );
  db.close();
});

test('记录一次机会：summary 不能为空', () => {
  const db = fixture();
  assert.throws(
    () => recordOpportunity(db, { type: 'project_completed', summary: '  ' }),
    /需要 summary/,
  );
  db.close();
});

test('记录一次机会：四种主要类型都支持', () => {
  const db = fixture();
  for (const type of ['project_completed', 'milestone_completed', 'project_bottleneck', 'periodic_review']) {
    const res = recordOpportunity(db, {
      type, summary: `关于 ${type}`, project_id: 'p1', task_or_stage_id: 's1',
    });
    assert.equal(res.action, 'inserted', `${type} 应该能记录`);
  }
  assert.equal(opportunityCounts(db).length, 4);
  db.close();
});

// ── 合并（§6.3）────────────────────────────────────────────────────

test('同一阶段同一类型的重复通知 ⇒ 合并，不新建', () => {
  const db = fixture();
  const rec = {
    type: 'project_bottleneck',
    summary: '原来的方法推不动了',
    project_id: 'p1', task_or_stage_id: 's1',
    evidence_refs: ['e1'],
  };
  const a = recordOpportunity(db, rec);
  const b = recordOpportunity(db, rec);
  const c = recordOpportunity(db, rec);
  assert.equal(a.action, 'inserted');
  assert.equal(b.action, 'reinforced');
  assert.equal(c.count, 3);
  assert.equal(listOpportunities(db, {}).length, 1, '不该产生多行');
  db.close();
});

test('内容变了（有了新实践/结果）⇒ 更新并重新变回 pending', () => {
  const db = fixture();
  const base = {
    type: 'project_bottleneck', project_id: 'p1', task_or_stage_id: 's1',
  };
  recordOpportunity(db, { ...base, summary: '原来的障碍', evidence_refs: ['e1'] });
  const res = recordOpportunity(db, {
    ...base, summary: '障碍变了，换了个方向', evidence_refs: ['e1', 'e2'],
  });
  assert.equal(res.action, 'updated');
  const rows = listOpportunities(db, {});
  assert.equal(rows.length, 1);
  assert.match(rows[0].summary, /障碍变了/);
  db.close();
});

test('不同的阶段 ⇒ 不同的事件', () => {
  const db = fixture();
  recordOpportunity(db, {
    type: 'project_completed', summary: 'a', project_id: 'p1', task_or_stage_id: 's1',
  });
  recordOpportunity(db, {
    type: 'project_completed', summary: 'b', project_id: 'p1', task_or_stage_id: 's2',
  });
  assert.equal(listOpportunities(db, {}).length, 2);
  db.close();
});

test('不同的类型 ⇒ 不同的事件（同一阶段）', () => {
  const db = fixture();
  recordOpportunity(db, {
    type: 'project_completed', summary: 'a', project_id: 'p1', task_or_stage_id: 's1',
  });
  recordOpportunity(db, {
    type: 'project_bottleneck', summary: 'b', project_id: 'p1', task_or_stage_id: 's1',
  });
  assert.equal(listOpportunities(db, {}).length, 2);
  db.close();
});

// ── 状态 ──────────────────────────────────────────────────────────

test('默认只列 pending', () => {
  const db = fixture();
  const res = recordOpportunity(db, {
    type: 'project_completed', summary: 'a', project_id: 'p1', task_or_stage_id: 's1',
  });
  assert.equal(listOpportunities(db, {}).length, 1);
  updateOpportunityStatus(db, res.id, 'reviewed');
  assert.equal(listOpportunities(db, {}).length, 0, '已处理的不是新机会');
  assert.equal(listOpportunities(db, { statuses: ['reviewed'] }).length, 1);
  db.close();
});

test('按最早优先（材料可能已经不新鲜）', () => {
  const db = fixture();
  const a = recordOpportunity(db, {
    type: 'project_completed', summary: '早的', project_id: 'p1', task_or_stage_id: 's1',
  });
  // 制造时间差
  db.prepare('UPDATE reflection_opportunity SET updated_at = ? WHERE id = ?').run(1000, a.id);
  recordOpportunity(db, {
    type: 'project_completed', summary: '晚的', project_id: 'p1', task_or_stage_id: 's2',
  });
  const rows = listOpportunities(db, {});
  assert.equal(rows[0].id, a.id, '最早的应该先处理');
  db.close();
});

test('updateOpportunityStatus：未知 id 返回 not_found', () => {
  const db = fixture();
  assert.equal(updateOpportunityStatus(db, 'opp_nope', 'reviewed').action, 'not_found');
  db.close();
});

test('OPPORTUNITY_TYPES 包含方案 §6.3 的五种', () => {
  for (const t of ['project_completed', 'milestone_completed', 'project_bottleneck',
    'periodic_review', 'cognitive_lead']) {
    assert.ok(OPPORTUNITY_TYPES.has(t), `缺少 ${t}`);
  }
});
