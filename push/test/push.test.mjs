
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPushQueue, inQuietHours, arrivalRate } from '../src/push.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('入队', () => {
  const q = createPushQueue();
  assert.equal(q.enqueue({ id: 'a' }).ok, true);
  assert.equal(q.size(), 1);
});
test('重复 id 被拒', () => {
  const q = createPushQueue();
  q.enqueue({ id: 'a' }); q.drain();
  assert.equal(q.enqueue({ id: 'a' }).reason, 'duplicate');
});
test('窗口内同组合并', () => {
  const c = clock();
  const q = createPushQueue({ mergeWindowMs: 1000, now: c.now });
  q.enqueue({ id: '1', group: 'chat' });
  c.tick(100);
  assert.equal(q.enqueue({ id: '2', group: 'chat' }).merged, true);
  assert.equal(q.size(), 1);
});
test('窗口外不合并', () => {
  const c = clock();
  const q = createPushQueue({ mergeWindowMs: 100, now: c.now });
  q.enqueue({ id: '1', group: 'g' });
  c.tick(500);
  assert.equal(q.enqueue({ id: '2', group: 'g' }).merged, false);
});
test('drain 带合并计数', () => {
  const c = clock();
  const q = createPushQueue({ mergeWindowMs: 1000, now: c.now });
  q.enqueue({ id: '1', group: 'g' }); q.enqueue({ id: '2', group: 'g' });
  const out = q.drain();
  assert.equal(out.length, 1);
  assert.equal(out[0].mergedCount, 1);
});
test('drain 后清空', () => {
  const q = createPushQueue();
  q.enqueue({ id: 'a' }); q.drain();
  assert.equal(q.size(), 0);
});

test('夜间静默', () => {
  assert.equal(inQuietHours(23), true);
});
test('凌晨静默', () => {
  assert.equal(inQuietHours(3), true);
});
test('白天不静默', () => {
  assert.equal(inQuietHours(12), false);
});
test('边界小时属于静默', () => {
  assert.equal(inQuietHours(22), true);
  assert.equal(inQuietHours(8), false);
});
test('非法小时返回 null', () => {
  assert.equal(inQuietHours(24), null);
});

test('到达率', () => {
  assert.equal(arrivalRate(80, 100), 0.8);
});
test('零目标返回 -1', () => {
  assert.equal(arrivalRate(1, 0), -1);
});
