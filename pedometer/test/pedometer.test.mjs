
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { steps, cadence, splitByDay, distance } from '../src/pedometer.mjs';

const wave = (n, gap) => Array.from({ length: n }, (_, i) => ({ t: i * gap, v: 2 }));
test('简单步伐计数', () => {
  assert.equal(steps(wave(5, 400)), 5);
});
test('间隔太短被去抖', () => {
  // 涨幅一直在阈值之上、但每次间隔不足 250ms，只算一步
  assert.equal(steps(wave(5, 50)), 1);
});
test('低于阈值不算', () => {
  assert.equal(steps([{ t: 0, v: 0.1 }]), 0);
});
test('步频在合理区间', () => {
  assert.equal(cadence([0, 500, 1000, 1500]).valid, true);
});
test('步频过低无效', () => {
  assert.equal(cadence([0, 10000]).valid, false);
});
test('样本不足无效', () => {
  assert.equal(cadence([0]).valid, false);
});
test('按日拆分', () => {
  const r = splitByDay([Date.UTC(2026, 0, 1, 10), Date.UTC(2026, 0, 2, 10)]);
  assert.equal(r.length, 2);
});
test('同一天累加', () => {
  const r = splitByDay([Date.UTC(2026, 0, 1, 10), Date.UTC(2026, 0, 1, 12)]);
  assert.equal(r[0].count, 2);
});
test('距离按身高估算', () => {
  assert.ok(distance(1000, 170) > 0);
});
test('步数翻倍距离翻倍', () => {
  assert.equal(distance(2000, 170), distance(1000, 170) * 2);
});
