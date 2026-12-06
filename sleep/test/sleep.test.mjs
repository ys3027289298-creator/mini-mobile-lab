
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sleepOnset, stage, segments, effective } from '../src/sleep.mjs';

test('连续静止后判定入睡', () => {
  const s = new Array(50).fill(0.01);
  assert.equal(sleepOnset(s).found, true);
});
test('中间有活动则重来', () => {
  const s = [...new Array(20).fill(0.01), 0.5, ...new Array(20).fill(0.01)];
  assert.equal(sleepOnset(s).found, false);
});
test('全程活动不入睡', () => {
  assert.equal(sleepOnset(new Array(50).fill(0.5)).found, false);
});
test('极低活动判为深睡', () => {
  assert.equal(stage(0.001), 'deep');
});
test('中等活动判为浅睡', () => {
  assert.equal(stage(0.05), 'light');
});
test('高活动判为清醒', () => {
  assert.equal(stage(0.5), 'awake');
});
test('长醒切断睡眠段', () => {
  const r = segments([
    { start: 0, end: 100, stage: 'light' },
    { start: 100, end: 400000, stage: 'awake' },
    { start: 400000, end: 500000, stage: 'light' },
  ]);
  assert.equal(r.length, 2);
});
test('短醒不切断', () => {
  const r = segments([
    { start: 0, end: 100, stage: 'light' },
    { start: 100, end: 200, stage: 'awake' },
    { start: 200, end: 300, stage: 'light' },
  ]);
  assert.equal(r.length, 1);
});
test('有效时长累加', () => {
  assert.equal(effective([{ start: 0, end: 100 }, { start: 200, end: 300 }]), 200);
});
