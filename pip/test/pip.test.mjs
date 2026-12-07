
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canEnter, place, gesture, backFullscreen } from '../src/pip.mjs';

test('有视频且播放中可进入', () => {
  assert.equal(canEnter({ hasVideo: true, playing: true }).ok, true);
});
test('无视频被拒', () => {
  assert.equal(canEnter({}).reason, 'no_video');
});
test('未播放被拒', () => {
  assert.equal(canEnter({ hasVideo: true, playing: false }).reason, 'not_playing');
});
test('版权保护被拒', () => {
  assert.equal(canEnter({ hasVideo: true, playing: true, drm: true }).reason, 'drm');
});
test('位置被夹在区域内', () => {
  const r = place({ x: 9999, y: 9999, width: 200, height: 120 }, { width: 400, height: 800 });
  assert.ok(r.x + r.width <= 400);
});
test('尺寸不低于下限', () => {
  assert.equal(place({ x: 0, y: 0, width: 10, height: 10 }, { width: 400, height: 800 }).width, 160);
});
test('双击切换尺寸', () => {
  assert.equal(gesture('doubletap', {}).action, 'toggle_size');
});
test('甩出去关闭', () => {
  assert.equal(gesture('fling', {}).reason, 'fling_out');
});
test('回到全屏保留位置', () => {
  assert.equal(backFullscreen({ position: 42 }).position, 42);
});
