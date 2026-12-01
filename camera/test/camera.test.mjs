
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickResolution, scanWindow, mapOrientation, degrade } from '../src/camera.mjs';

const res = [{ w: 640, h: 480 }, { w: 1280, h: 720 }, { w: 1920, h: 1080 }];

test('选不小于目标的最小档', () => {
  assert.deepEqual(pickResolution({ w: 700, h: 500 }, res), { w: 1280, h: 720 });
});
test('目标很小时取最小档', () => {
  assert.deepEqual(pickResolution({ w: 100, h: 100 }, res), { w: 640, h: 480 });
});
test('目标超最大取最大', () => {
  assert.deepEqual(pickResolution({ w: 4000, h: 3000 }, res), { w: 1920, h: 1080 });
});
test('空列表返回 null', () => {
  assert.equal(pickResolution({ w: 1, h: 1 }, []), null);
});

test('取景框居中', () => {
  const w = scanWindow({ viewW: 400, viewH: 400 });
  assert.equal(w.x, 200 - w.w / 2);
});
test('窄屏取景框不越界', () => {
  const w = scanWindow({ viewW: 100, viewH: 800 });
  assert.ok(w.w <= 100);
});
test('取景框有最小边长', () => {
  const w = scanWindow({ viewW: 1000, viewH: 1000, minSide: 0.3 });
  assert.ok(w.h >= 300 * 0.5);
});

test('方向换算', () => {
  assert.equal(mapOrientation(90, 0), 90);
});
test('负角度归正', () => {
  assert.equal(mapOrientation(0, 90), 270);
});

test('拒绝给出去设置', () => {
  assert.equal(degrade('denied').action, 'open_settings');
});
test('永久拒绝提示', () => {
  assert.ok(degrade('blocked').message.includes('永久'));
});
test('占用让等待', () => {
  assert.equal(degrade('busy').action, 'wait');
});
test('未知原因给通用提示', () => {
  assert.equal(degrade('x').action, 'none');
});
