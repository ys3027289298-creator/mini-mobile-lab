// 同一串操作重放两次，提示条数与完整事件轨迹必须一致（反馈的硬性验收）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayTwice, runCanonicalReplay, EXPECTED, CANONICAL_SCRIPT } from '../bench/replay-scenario.mjs';

test('固定操作串重放两次：条数相同且轨迹完全一致', () => {
  const replay = replayTwice();
  assert.deepEqual(replay.displayedCounts, [EXPECTED.displayedCount, EXPECTED.displayedCount]);
  assert.equal(replay.identicalTrace, true);
});

test('固定操作串的条数与顺序符合规格（6 条：3 即时 + 3 队列晋升）', () => {
  const r = runCanonicalReplay();
  assert.equal(r.displayedCount, EXPECTED.displayedCount);
  assert.deepEqual(r.displayOrder, EXPECTED.order);
  assert.equal(r.stuck, 0);
  assert.equal(r.finalCurrent, null);
  assert.equal(r.pending, 0);
  assert.equal(r.pendingTimers, 0);
  assert.equal(CANONICAL_SCRIPT.length, 10);
});

test('重放中覆盖去重、队列满、错误打断三类分支', () => {
  const r = runCanonicalReplay();
  assert.equal(r.tally.duplicate, 2);
  assert.equal(r.tally.queueFull, 2);
  assert.equal(r.tally.interrupted, 2);
  assert.equal(r.tally.queued, 3);
  // 两次错误打断的事件都在轨迹里
  const interrupts = r.events.filter((e) => e.type === 'interrupt');
  assert.equal(interrupts.length, 2);
  assert.deepEqual(interrupts.map((e) => e.by), ['网络超时，请重试', '提交失败：字段为空']);
});

test('换一个等价但独立的运行实例，结果仍一致（无共享可变状态）', () => {
  const a = runCanonicalReplay();
  const b = runCanonicalReplay();
  assert.deepEqual(a.displayOrder, b.displayOrder);
  assert.deepEqual(a.opTrace, b.opTrace);
  assert.equal(a.displayedCount, b.displayedCount);
});
