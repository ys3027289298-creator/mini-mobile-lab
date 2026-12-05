
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detect, allowRotate, breakpoint, createDebounce } from '../src/orientation.mjs';

test('宽大于高是横屏', () => {
  assert.equal(detect(800, 400), 'landscape');
});
test('高大于宽是竖屏', () => {
  assert.equal(detect(400, 800), 'portrait');
});
test('相等是方形', () => {
  assert.equal(detect(500, 500), 'square');
});
test('干净页面可转', () => {
  assert.equal(allowRotate({}).ok, true);
});
test('有未保存内容不可转', () => {
  assert.equal(allowRotate({}, { dirty: true }).reason, 'unsaved');
});
test('锁定方向的页面不可转', () => {
  assert.equal(allowRotate({ lockOrientation: true }).reason, 'locked');
});
test('宽度超过阈值变宽布局', () => {
  assert.equal(breakpoint(700, 'narrow'), 'wide');
});
test('阈值附近保持原布局', () => {
  assert.equal(breakpoint(610, 'wide'), 'wide');
  assert.equal(breakpoint(590, 'narrow'), 'narrow');
});
test('明显变窄才切换', () => {
  assert.equal(breakpoint(500, 'wide'), 'narrow');
});
test('防抖首次生效', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  assert.equal(d(1).applied, true);
});
test('间隔内不生效', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d(1);
  t = 10;
  assert.equal(d(2).applied, false);
});
