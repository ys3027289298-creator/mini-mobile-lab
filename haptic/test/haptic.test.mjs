
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickLevel, createThrottle, coordinate, respect, rank } from '../src/haptic.mjs';

test('点击用轻', () => {
  assert.equal(pickLevel('tap'), 'light');
});
test('错误用重', () => {
  assert.equal(pickLevel('error'), 'heavy');
});
test('未知上下文默认轻', () => {
  assert.equal(pickLevel('whatever'), 'light');
});
test('首次触发成功', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  assert.equal(th.fire('light').fired, true);
});
test('间隔内被节流', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  th.fire('light');
  t = 10;
  assert.equal(th.fire('medium').fired, false);
  assert.equal(th.flush(), 'medium');
});
test('超过间隔再触发', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  th.fire('light');
  t = 100;
  assert.equal(th.fire('heavy').fired, true);
});
test('同时开时只留一个', () => {
  const r = coordinate(true, true);
  assert.equal(r.play, 'haptic');
  assert.equal(r.skip, 'sound');
});
test('偏好音效则跳过震动', () => {
  const r = coordinate(true, true, { prefer: 'sound' });
  assert.equal(r.play, 'sound');
});
test('只开震动', () => {
  assert.equal(coordinate(true, false).play, 'haptic');
});
test('都关则无反馈', () => {
  assert.equal(coordinate(false, false).play, null);
});
test('系统开关优先级高', () => {
  assert.equal(respect(false, true), false);
});
test('两个都开才生效', () => {
  assert.equal(respect(true, true), true);
});
test('强度可比较', () => {
  assert.ok(rank('heavy') > rank('light'));
});
test('未知强度为 0', () => {
  assert.equal(rank('x'), 0);
});
