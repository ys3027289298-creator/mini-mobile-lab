
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drainPerHour, hoursLeft, level, thermalState } from '../src/battery.mjs';

test('累加耗电', () => {
  assert.equal(drainPerHour({ screen: 100, radio: 50 }), 150);
});
test('负数被拒', () => {
  assert.equal(drainPerHour({ a: -1 }), -1);
});
test('非对象返回 -1', () => {
  assert.equal(drainPerHour(null), -1);
});
test('可用时长', () => {
  assert.equal(hoursLeft(3000, 150), 20);
});
test('零耗电返回 -1', () => {
  assert.equal(hoursLeft(3000, 0), -1);
});
test('正常档位', () => {
  assert.equal(level(80), 'normal');
});
test('省电档位', () => {
  assert.equal(level(15), 'saver');
});
test('极限档位', () => {
  assert.equal(level(5), 'critical');
});
test('边界值', () => {
  assert.equal(level(20), 'saver');
  assert.equal(level(10), 'critical');
});
test('非法电量返回 null', () => {
  assert.equal(level(101), null);
});
test('持续高负载降频', () => {
  const s = [{ cpu: 0.9, durMs: 40000 }];
  assert.equal(thermalState(s), 'throttled');
});
test('间歇高负载不降频', () => {
  const s = [{ cpu: 0.9, durMs: 10000 }, { cpu: 0.1, durMs: 5000 }, { cpu: 0.9, durMs: 10000 }];
  assert.equal(thermalState(s), 'nominal');
});
test('低负载保持正常', () => {
  assert.equal(thermalState([{ cpu: 0.2, durMs: 100000 }]), 'nominal');
});
test('非数组返回 null', () => {
  assert.equal(thermalState(null), null);
});
