/**
 * P0-1 回归测试：redact 不得破坏 JSON 结构。
 *
 * 2026-12-07 事故：nightly 自 12-05 起 100% 崩溃。
 * 根因：collector/normalize.mjs 对 `JSON.stringify(...)` 的**结果**做正则
 * 替换（redact），第三分支 `[^\s"',;]{8,}` 会把结尾反斜杠一起吞掉——
 * `\\"` → `\"`，JSON 字符串终止引号被吃掉 → JSON.parse 抛 SyntaxError。
 *
 * 毒会话：session-bd8a9216-3512-47f7-81f9-0198ca39cc72
 * 复现得到与生产完全相同的 position 5935。
 *
 * 本测试直接用真实毒会话文件跑 normalizeSession，断言：
 *   1) 不抛异常
 *   2) 每个 episode 的 attempts 都是合法 JSON（能被 parse 回来）
 *   3) 密钥确实被脱敏（没有明文 sk- 残留）
 */
import assert from 'node:assert/strict';
import { decodeSessionLog, parseEvents } from '../lib/zstd.mjs';
import { redact } from '../lib/redact.mjs';
import { normalizeSession } from '../collector/normalize.mjs';

const POISON = '/root/.dsh/sessions/--root-project-workspace-stock-selector-v2--/'
  + 'session-bd8a9216-3512-47f7-81f9-0198ca39cc72/session.v4.jsonl.zstd';

// **生产真实 limits**（config.mjs 的默认值）。
// 注意 maxAttemptsPerEpisode=24 不是 8——用 8 会把毒事件 seq 425 裁掉，
// 测试就失去鉴别力（旧代码也会"通过"）。
const LIMITS = {
  objectiveChars: 400,
  resultChars: 600,
  argDigestChars: 200,
  outputHeadChars: 200,
  outputTailChars: 300,
  maxAttemptsPerEpisode: 24,
  maxEvidenceRefs: 12,
};

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

function loadPoison() {
  const decoded = decodeSessionLog(POISON);
  const { events } = parseEvents(decoded.text);
  return events;
}

const CTX = {
  sessionId: 'session-bd8a9216-3512-47f7-81f9-0198ca39cc72',
  machineId: 'test-machine',
  project: 'test-project',
  rawBytes: 0,
};

test('毒会话不再让 normalizeSession 抛异常', () => {
  const events = loadPoison();
  assert.ok(events.length > 0, '毒会话应能解出事件');
  const episodes = normalizeSession(events, CTX, LIMITS);
  assert.ok(episodes.length > 0, '应产出 episode');
  console.log(`     产出 ${episodes.length} 个 episode`);
});

test('毒事件（seq 425）本身能安全处理', () => {
  // seq 425 是定位到的毒事件：args 里含 `\\\"DASHSCOPE_API_KEY=sk-...\\\"`。
  // 旧写法 redact(JSON.stringify(blob)) 再 JSON.parse 会在这里抛
  // "Expected ',' or '}' after property value"。
  const events = loadPoison();
  const poison = events.find((e) => e.seq === 425);
  assert.ok(poison, '应找到 seq 425 的毒事件');
  const args = poison.data?.arguments ?? '';
  assert.ok(args.includes('DASHSCOPE_API_KEY'), 'seq 425 应是含密钥的 bash 调用');

  // 走真实的 episode 组装路径：把该 args 放进 attemptBlob
  const episodes = normalizeSession(events, CTX, LIMITS);
  assert.ok(episodes.length > 0, '应产出 episode');
  for (const e of episodes) {
    assert.doesNotThrow(() => JSON.parse(e.attempts),
      `episode ${e.episode_id} 的 attempts 必须是合法 JSON`);
  }
  // 毒 args 会被 normalize 裁剪成 digest（argDigestChars），所以看不到全文。
  // 但含 seq 425 的那个 episode 必须存在且结构合法。
  const withPoison = episodes.filter((e) => e.attempts.includes('"seq":425'));
  assert.ok(withPoison.length > 0, '含 seq 425 的 episode 应被产出');
});

test('redact 单独作用于毒 args 时不再破坏 JSON 结构', () => {
  // 直接验证机制：redact 作用在**文本**上（不再作用于 JSON.stringify 的结果），
  // 输出应是可被 JSON.parse 的合法 JSON 字符串。
  const events = loadPoison();
  const poison = events.find((e) => e.seq === 425);
  const args = poison.data?.arguments ?? '';
  const blob = JSON.stringify({ args });
  assert.doesNotThrow(() => JSON.parse(blob), '原始 args 本身是合法 JSON');
  // 关键：旧写法（redact 整串再 parse）在这里会抛；新写法不会走到这一步。
  const redacted = redact(args);
  assert.equal(typeof redacted.text, 'string');
  assert.ok(!/sk-[A-Za-z0-9_-]{16,}/.test(redacted.text), '不应残留明文 key');
});

test('每个 episode 的 attempts 都是合法 JSON', () => {
  const decoded = decodeSessionLog(POISON);
  const { events } = parseEvents(decoded.text);
  const episodes = normalizeSession(events, {
    sessionId: 'session-bd8a9216-3512-47f7-81f9-0198ca39cc72',
    machineId: 'test-machine',
    project: 'test-project',
    rawBytes: decoded.text.length,
  }, LIMITS);
  for (const ep of episodes) {
    assert.doesNotThrow(() => JSON.parse(ep.attempts),
      `episode ${ep.episode_id} 的 attempts 不是合法 JSON`);
    assert.equal(typeof ep.objective, 'string');
    assert.equal(typeof ep.result, 'string');
  }
});

test('密钥被脱敏（无明文 sk- 残留）', () => {
  const decoded = decodeSessionLog(POISON);
  const { events } = parseEvents(decoded.text);
  const episodes = normalizeSession(events, {
    sessionId: 'session-bd8a9216-3512-47f7-81f9-0198ca39cc72',
    machineId: 'test-machine',
    project: 'test-project',
    rawBytes: decoded.text.length,
  }, LIMITS);
  for (const ep of episodes) {
    const blob = `${ep.objective}\n${ep.result}\n${ep.attempts}`;
    // 脱敏后允许保留结构提示（sk- / sk-sp- / NAME_API_KEY=），但不允许
    // 出现完整的 16 位以上 key 尾巴。
    assert.ok(!/sk-[A-Za-z0-9_-]{16,}/.test(blob),
      `episode ${ep.episode_id} 残留明文 key`);
    assert.ok(!/sk-sp-[A-Za-z0-9._-]{8,}/.test(blob),
      `episode ${ep.episode_id} 残留明文 sk-sp key`);
  }
});

console.log(`\n${passed} passed`);
