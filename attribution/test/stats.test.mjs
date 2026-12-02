import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, nearestRankPercentile, median, mean, maxRelativeDeviation, msToMinutes } from '../src/stats.mjs';

test('Type-7 分位数：奇数样本取中间', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 0), 1);
  assert.equal(percentile([1, 2, 3, 4, 5], 1), 5);
});

test('Type-7 分位数：偶数样本线性插值', () => {
  // h = (4-1)*0.9 = 2.7 → s[2]=3 与 s[3]=4 之间 0.7
  assert.ok(Math.abs(percentile([1, 2, 3, 4], 0.9) - 3.7) < 1e-12);
  // P90 of 1..100: h=89.1 → 90 + 0.1*(91-90) = 90.1
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.ok(Math.abs(percentile(xs, 0.9) - 90.1) < 1e-12);
});

test('分位数忽略非有限值且不修改原数组', () => {
  const xs = [3, 1, Number.NaN, 2, Infinity];
  assert.equal(percentile(xs, 0.5), 2);
  assert.deepEqual(xs, [3, 1, Number.NaN, 2, Infinity]);
  assert.equal(percentile([], 0.9), undefined);
});

test('最近秩分位数口径', () => {
  assert.equal(nearestRankPercentile([1, 2, 3, 4], 0.9), 4); // ceil(3.6)=4 → index 3
  assert.equal(nearestRankPercentile([1, 2, 3, 4, 5], 0.9), 5);
});

test('median 与 mean', () => {
  assert.equal(median([1, 2, 3]), 2);
  assert.equal(mean([1, 2, 3, 4]), 2.5);
});

test('最大相对偏差用于两成稳健性', () => {
  assert.ok(maxRelativeDeviation([100, 110, 95], 100) < 0.11);
  // 三个值相对中位数 26 的漂移都远小于 0.2
  assert.ok(maxRelativeDeviation([25.97, 26.69, 25.46], 26) <= 0.05);
  assert.equal(maxRelativeDeviation([], 1), undefined);
});

test('毫秒转分钟', () => {
  assert.equal(msToMinutes(60000), 1);
  assert.ok(Math.abs(msToMinutes(1558238) - 25.9706) < 1e-3);
});
