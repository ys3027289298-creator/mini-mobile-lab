
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insets, usable, withinSafe, createDebounce } from '../src/notch.mjs';

test('竖屏保持原值', () => {
  assert.deepEqual(insets({ top: 44, bottom: 34 }), { top: 44, right: 0, bottom: 34, left: 0 });
});
test('横屏顶部取两侧较大者', () => {
  const r = insets({ top: 44, left: 30 }, 'landscape');
  assert.equal(r.top, 44);
});
test('横屏左右互换', () => {
  const r = insets({ right: 20, bottom: 34 }, 'landscape');
  assert.equal(r.right, 34);
});
test('缺字段补零', () => {
  assert.deepEqual(insets({}), { top: 0, right: 0, bottom: 0, left: 0 });
});
test('可用宽度减去左右', () => {
  assert.equal(usable({ width: 400, height: 800 }, { left: 20, right: 20, top: 0, bottom: 0 }).width, 360);
});
test('可用高度减去上下', () => {
  assert.equal(usable({ width: 400, height: 800 }, { left: 0, right: 0, top: 44, bottom: 34 }).height, 722);
});
test('完全在安全区内', () => {
  const inset = { top: 44, right: 0, bottom: 34, left: 0 };
  assert.equal(withinSafe({ x: 0, y: 50, width: 100, height: 100 }, inset, { width: 400, height: 800 }), true);
});
test('压到顶部安全区', () => {
  const inset = { top: 44, right: 0, bottom: 34, left: 0 };
  assert.equal(withinSafe({ x: 0, y: 10, width: 100, height: 100 }, inset, { width: 400, height: 800 }), false);
});
test('超出底部', () => {
  const inset = { top: 0, right: 0, bottom: 34, left: 0 };
  assert.equal(withinSafe({ x: 0, y: 700, width: 100, height: 100 }, inset, { width: 400, height: 800 }), false);
});
test('首次立即生效', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  assert.equal(d.push(1).applied, true);
});
test('间隔内被防抖', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d.push(1);
  t = 10;
  assert.equal(d.push(2).applied, false);
  assert.equal(d.flush(), 2);
});
