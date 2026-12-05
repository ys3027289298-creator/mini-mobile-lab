
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTurnOn, autoOff, brightness, reconcile } from '../src/torch.mjs';

test('正常可开', () => {
  assert.equal(canTurnOn({ battery: 0.8, temperature: 30 }).ok, true);
});
test('过热不可开', () => {
  assert.equal(canTurnOn({ temperature: 50, battery: 0.8 }).reason, 'too_hot');
});
test('电量低不可开', () => {
  assert.equal(canTurnOn({ battery: 0.1, temperature: 30 }).reason, 'low_battery');
});
test('相机占用不可开', () => {
  assert.equal(canTurnOn({ cameraInUse: true, battery: 0.8, temperature: 30 }).reason, 'camera_busy');
});
test('已过热标记不可开', () => {
  assert.equal(canTurnOn({ overheated: true, battery: 0.8, temperature: 30 }).reason, 'overheated');
});
test('未超时长不关', () => {
  assert.equal(autoOff(0, 1000).off, false);
});
test('超时长要关', () => {
  assert.equal(autoOff(0, 700000).off, true);
});
test('没开过不关', () => {
  assert.equal(autoOff(null, 1000).off, false);
});
test('零亮度关灯', () => {
  assert.equal(brightness(0).torch, false);
});
test('非零只能开', () => {
  assert.equal(brightness(5).torch, true);
});
test('状态一致不变', () => {
  assert.equal(reconcile(true, true).changed, false);
});
test('状态不一致以系统为准', () => {
  const r = reconcile(true, false);
  assert.equal(r.state, false);
  assert.equal(r.changed, true);
});
