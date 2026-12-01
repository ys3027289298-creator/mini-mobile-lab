
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dpToPx, pxToDp, scaleFromDesign, safeInset, contentBox } from '../src/viewport.mjs';

test('dp 转 px', () => {
  assert.equal(dpToPx(10, 3), 30);
});
test('dp 转 px 四舍五入', () => {
  assert.equal(dpToPx(10.2, 3), 31);
});
test('密度非法返回 -1', () => {
  assert.equal(dpToPx(10, 0), -1);
});
test('px 转 dp', () => {
  assert.equal(pxToDp(30, 3), 10);
});
test('设计稿等比缩放', () => {
  // 414 / 375 = 1.104，在 [0.8, 1.4] 内，不夹
  assert.equal(scaleFromDesign(300, 375, 414), 331);
});
test('窄屏也按比例缩', () => {
  // 320 / 375 = 0.853
  assert.equal(scaleFromDesign(300, 375, 320), 256);
});
test('缩放有上下限', () => {
  assert.equal(scaleFromDesign(300, 375, 3000), Math.round(300 * 1.4));
});
test('设计宽度为 0 返回 -1', () => {
  assert.equal(scaleFromDesign(10, 0, 375), -1);
});
test('安全区负数归零', () => {
  assert.deepEqual(safeInset({ top: -5, bottom: 20 }), { top: 0, bottom: 20, left: 0, right: 0 });
});
test('安全区缺字段补零', () => {
  assert.deepEqual(safeInset({}), { top: 0, bottom: 0, left: 0, right: 0 });
});
test('内容区扣掉安全区', () => {
  assert.deepEqual(contentBox({ w: 375, h: 812 }, { top: 44, bottom: 34 }), { w: 375, h: 734 });
});
test('安全区超过屏幕不返回负数', () => {
  assert.deepEqual(contentBox({ w: 100, h: 100 }, { left: 200 }), { w: 0, h: 100 });
});
