
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inside, createState, dwell, throttle } from '../src/geofence.mjs';

const fence = { lat: 39.9, lng: 116.4, radius: 1000 };
test('围栏中心在内', () => {
  assert.equal(inside({ lat: 39.9, lng: 116.4 }, fence), true);
});
test('远处在外', () => {
  assert.equal(inside({ lat: 40.5, lng: 116.4 }, fence), false);
});
test('边界附近按半径判定', () => {
  // 纬度差 0.005 度约 556 米，在 1 公里内
  assert.equal(inside({ lat: 39.905, lng: 116.4 }, fence), true);
});
test('进入触发', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  assert.equal(s.update('f', 900).to, 'in');
});
test('离开触发', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  s.update('f', 900);
  assert.equal(s.update('f', 1300).to, 'out');
});
test('滞回区内不抖动', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  s.update('f', 900);
  assert.equal(s.update('f', 1100).changed, false);
});
test('状态查询', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  s.update('f', 900);
  assert.equal(s.get('f'), 'in');
});
test('默认在外', () => {
  assert.equal(createState({ enterRadius: 1, exitRadius: 2 }).get('x'), 'out');
});
test('停留够久算到访', () => {
  assert.equal(dwell(0, 120000).counted, true);
});
test('路过不算', () => {
  assert.equal(dwell(0, 1000).counted, false);
});
test('还在里面算未结束', () => {
  assert.equal(dwell(0, null).open, true);
});
test('未到间隔不执行', () => {
  assert.equal(throttle(0, 5000).run, false);
});
test('超过间隔执行', () => {
  assert.equal(throttle(0, 20000).run, true);
});
