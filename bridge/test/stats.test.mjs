
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, mean } from '../src/stats.mjs';

test('最近秩百分位：空样本返回 undefined', () => {
  assert.equal(percentile([], 0.99), undefined);
});

test('最近秩百分位：单样本就是它自己', () => {
  assert.equal(percentile([42], 0.99), 42);
});

test('p50 取中位（奇数个）', () => {
  assert.equal(percentile([3, 1, 2, 5, 4], 0.5), 3);
});

test('p99 最近秩：100 个样本取第 99 个', () => {
  const arr = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(arr, 0.99), 99);
});

test('同一输入重复计算结果完全一致（无插值无随机）', () => {
  const arr = [12, 8, 40, 26, 9, 11, 300, 15, 7, 55];
  const a = percentile(arr, 0.9);
  const b = percentile([...arr].reverse(), 0.9);
  assert.equal(a, b);
});

test('百分位对乱序输入与排序输入等价', () => {
  const arr = [5, 1, 9, 3, 7, 2, 8, 4, 6];
  assert.equal(percentile(arr, 0.9), percentile([...arr].sort((x, y) => x - y), 0.9));
});

test('均值只作对照：右尾分布里均值明显大于中位数', () => {
  const samples = [10, 10, 10, 10, 10, 10, 10, 10, 10, 500];
  assert.ok(mean(samples) > percentile(samples, 0.5));
});
