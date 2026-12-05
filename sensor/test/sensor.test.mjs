
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sampleInterval, lowpass, alphaFor, countSteps, filterOutliers } from '../src/sensor.mjs';

test('50Hz 是 20 毫秒', () => {
  assert.equal(sampleInterval(50), 20);
});
test('非法频率返回 -1', () => {
  assert.equal(sampleInterval(0), -1);
});

test('alpha 为 0 保持旧值', () => {
  assert.equal(lowpass(10, 100, 0), 10);
});
test('alpha 为 1 完全跟随', () => {
  assert.equal(lowpass(10, 100, 1), 100);
});
test('中间值介于两者', () => {
  const v = lowpass(0, 100, 0.5);
  assert.ok(v > 0 && v < 100);
});
test('alpha 越界被夹', () => {
  assert.equal(lowpass(0, 100, 5), 100);
});

test('截止越低 alpha 越小', () => {
  assert.ok(alphaFor(1, 0.02) < alphaFor(10, 0.02));
});
test('非法参数返回 -1', () => {
  assert.equal(alphaFor(0, 0.02), -1);
});

test('单峰计一步', () => {
  assert.equal(countSteps([0, 0, 2, 0, 0]), 1);
});
test('峰太近不重复计', () => {
  assert.equal(countSteps([2, 2, 2], { minGap: 5 }), 1);
});
test('间隔够了计两步', () => {
  assert.equal(countSteps([2, 0, 0, 0, 0, 0, 2], { minGap: 3 }), 2);
});
test('全低于阈值不计', () => {
  assert.equal(countSteps([0.1, 0.2]), 0);
});

test('正常样本不丢', () => {
  assert.equal(filterOutliers([1, 2, 3]).dropped, 0);
});
test('超量程被丢', () => {
  assert.equal(filterOutliers([1, 100], { max: 20 }).dropped, 1);
});
test('丢太多要报警', () => {
  const r = filterOutliers([100, 200, 1], { max: 20 });
  assert.equal(r.alert, true);
});
test('空样本不报警', () => {
  assert.equal(filterOutliers([]).alert, false);
});
