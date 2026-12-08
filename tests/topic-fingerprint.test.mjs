/**
 * 主题指纹稳定性测试（2026-12-07 修审阅 #2）。
 *
 * 旧实现 `model_topic_${i+1}` 是**每次重新聚类的序号**——这次第 1 组是
 * "分段生成"，下次可能是"日志规范"，冷却机制会把**不同主题**误判成"研究过"
 * （实测 model_topic_1 被研究 23 次）。
 *
 * 指纹必须满足：同一组主张 → 同一 id；不同组 → 不同 id；与聚类顺序无关。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { topicFingerprint } from '../learner/topics.mjs';

const member = (id) => ({ id, content: `内容 ${id}` });

test('同一组主张得到同一 id（与顺序无关）', () => {
  const a = topicFingerprint({ members: [member('c1'), member('c2')], practice: '分段生成' });
  const b = topicFingerprint({ members: [member('c2'), member('c1')], practice: '分段生成' });
  assert.equal(a, b, '成员顺序不同不应改变 id');
  assert.match(a, /^model_topic_[0-9a-f]{10}$/, 'id 应是 10 位十六进制指纹');
});

test('不同组主张得到不同 id', () => {
  const a = topicFingerprint({ members: [member('c1'), member('c2')], practice: '分段生成' });
  const b = topicFingerprint({ members: [member('c1'), member('c3')], practice: '分段生成' });
  assert.notEqual(a, b, '成员不同应给出不同 id');
});

test('不同实践描述得到不同 id', () => {
  const a = topicFingerprint({ members: [member('c1'), member('c2')], practice: '分段生成' });
  const b = topicFingerprint({ members: [member('c1'), member('c2')], practice: '日志规范' });
  assert.notEqual(a, b, '实践不同应给出不同 id');
});

test('id 不含序号', () => {
  const a = topicFingerprint({ members: [member('c1'), member('c2')], practice: 'x' });
  assert.ok(!/model_topic_\d+$/.test(a), '不该是纯序号');
});
