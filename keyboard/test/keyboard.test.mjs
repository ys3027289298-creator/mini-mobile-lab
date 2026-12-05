
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occlusion, isCovered, scrollAmount, shouldDismiss } from '../src/keyboard.mjs';

test('无键盘不遮挡', () => {
  assert.equal(occlusion(800, 0).covered, false);
});
test('可见高度减去键盘', () => {
  assert.equal(occlusion(800, 300).visible, 500);
});
test('键盘比视口高时可见为 0', () => {
  assert.equal(occlusion(300, 400).visible, 0);
});
test('元素被遮住', () => {
  assert.equal(isCovered({ bottom: 600 }, { viewportHeight: 800, keyboardHeight: 300 }), true);
});
test('元素未被遮住', () => {
  assert.equal(isCovered({ bottom: 400 }, { viewportHeight: 800, keyboardHeight: 300 }), false);
});
test('偏移量参与判断', () => {
  assert.equal(isCovered({ bottom: 520 }, { viewportHeight: 800, keyboardHeight: 300, offset: 30 }), false);
});
test('不需滚动返回 0', () => {
  assert.equal(scrollAmount({ bottom: 400 }, { viewportHeight: 800, keyboardHeight: 300 }), 0);
});
test('需要滚动时滚到中部', () => {
  const a = scrollAmount({ bottom: 700 }, { viewportHeight: 800, keyboardHeight: 300 });
  assert.equal(a, 700 - 250);
});
test('聚焦时不收起', () => {
  assert.equal(shouldDismiss({ focused: true }), false);
});
test('有下一个焦点不收起', () => {
  assert.equal(shouldDismiss({ focused: false, nextFocused: true }), false);
});
test('仅滚动不收起', () => {
  assert.equal(shouldDismiss({ focused: false, scrollOnly: true }), false);
});
test('失焦且无后继才收起', () => {
  assert.equal(shouldDismiss({ focused: false }), true);
});
