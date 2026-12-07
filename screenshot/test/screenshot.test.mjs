
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crop, mask, confirmShare, name } from '../src/screenshot.mjs';

test('正常裁剪', () => {
  assert.deepEqual(crop({ width: 100, height: 100 }, { x: 10, y: 10, width: 50, height: 50 }), { x: 10, y: 10, width: 50, height: 50 });
});
test('越界被夹住', () => {
  assert.equal(crop({ width: 100, height: 100 }, { x: 90, y: 0, width: 50, height: 10 }).width, 10);
});
test('负坐标归零', () => {
  assert.equal(crop({ width: 100, height: 100 }, { x: -5, y: -5, width: 10, height: 10 }).x, 0);
});
test('与敏感区重叠要遮', () => {
  assert.equal(mask({ x: 0, y: 0, width: 100, height: 100 }, [{ x: 50, y: 50, width: 100, height: 100 }]).needMask, true);
});
test('不重叠不用遮', () => {
  assert.equal(mask({ x: 0, y: 0, width: 10, height: 10 }, [{ x: 500, y: 500, width: 10, height: 10 }]).needMask, false);
});
test('含敏感要确认', () => {
  assert.equal(confirmShare({ hasSensitive: true }).requireConfirm, true);
});
test('外发要确认', () => {
  assert.equal(confirmShare({ external: true }).reason, 'external');
});
test('普通截图不用确认', () => {
  assert.equal(confirmShare({}).requireConfirm, false);
});
test('文件名含区域', () => {
  assert.ok(name(0, { x: 1, y: 2, width: 3, height: 4 }).includes('1x2_3x4'));
});
