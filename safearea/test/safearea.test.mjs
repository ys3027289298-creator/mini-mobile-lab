
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insets, usable, rotate, needsScroll } from '../src/safearea.mjs';

test('有刘海顶部有内边距', () => {
  assert.equal(insets({ notch: true }).top, 44);
});
test('无刘海顶部为零', () => {
  assert.equal(insets({}).top, 0);
});
test('有home条底部有内边距', () => {
  assert.equal(insets({ homeBar: true }).bottom, 34);
});
test('可用高度扣安全区', () => {
  assert.equal(usable({ height: 800, notch: true, notchTop: 44 }).height, 756);
});
test('再扣键盘', () => {
  assert.equal(usable({ height: 800, notchTop: 44, notch: true }, 300).height, 456);
});
test('可用高度不为负', () => {
  assert.equal(usable({ height: 100, notch: true, notchTop: 400 }).height, 0);
});
test('竖屏刘海在顶', () => {
  assert.equal(rotate({ notch: true }, false).top, 44);
});
test('横屏刘海在左', () => {
  assert.equal(rotate({ notch: true }, true).left, 44);
});
test('横屏顶部为零', () => {
  assert.equal(rotate({ notch: true }, true).top, 0);
});
test('高度不足要滚动', () => {
  assert.equal(needsScroll(100).scroll, true);
});
test('高度够不滚动', () => {
  assert.equal(needsScroll(500).scroll, false);
});
