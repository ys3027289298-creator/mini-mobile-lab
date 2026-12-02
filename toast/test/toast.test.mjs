
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createToast, shouldInterrupt, offsetFor } from '../src/toast.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('空时直接显示', () => {
  const t = createToast();
  assert.equal(t.show('a').shown, true);
});
test('相同文案去重', () => {
  const t = createToast();
  t.show('a');
  assert.equal(t.show('a').reason, 'duplicate');
});
test('不同文案排队', () => {
  const t = createToast();
  t.show('a');
  assert.equal(t.show('b').queued, 1);
});
test('队列满拒绝', () => {
  const t = createToast({ maxQueue: 1 });
  t.show('a'); t.show('b');
  assert.equal(t.show('c').reason, 'queue_full');
});
test('到时切换到下一个', () => {
  const c = clock();
  const t = createToast({ duration: 100, now: c.now });
  t.show('a'); t.show('b');
  c.tick(200);
  assert.equal(t.tick().current.msg, 'b');
});
test('未到时不变', () => {
  const c = clock();
  const t = createToast({ duration: 100, now: c.now });
  t.show('a');
  assert.equal(t.tick().advanced, false);
});

test('错误提示打断', () => {
  assert.equal(shouldInterrupt('error'), true);
});
test('普通提示不打断', () => {
  assert.equal(shouldInterrupt('info'), false);
});
test('顶部偏移', () => {
  assert.equal(offsetFor({ top: 44 }).y, 44);
});
test('底部偏移为负', () => {
  assert.equal(offsetFor({ bottom: 34, place: 'bottom' }).y, -34);
});
