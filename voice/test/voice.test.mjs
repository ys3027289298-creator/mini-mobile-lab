
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vad, usable, join, shouldStopPlayback } from '../src/voice.mjs';

test('单段语音', () => {
  const levels = [...Array(30).fill(0.1), ...Array(40).fill(0)];
  const s = vad(levels);
  assert.equal(s.length, 1);
});
test('两段之间静音被切开', () => {
  const levels = [...Array(30).fill(0.1), ...Array(40).fill(0), ...Array(30).fill(0.1), ...Array(40).fill(0)];
  assert.equal(vad(levels).length, 2);
});
test('静音不够长不切', () => {
  const levels = [...Array(30).fill(0.1), ...Array(5).fill(0), ...Array(30).fill(0.1), ...Array(40).fill(0)];
  assert.equal(vad(levels).length, 1);
});
test('全程静音无片段', () => {
  assert.equal(vad(Array(100).fill(0)).length, 0);
});
test('太短片段不可用', () => {
  assert.equal(usable({ start: 0, end: 5 }).ok, false);
});
test('够长可用', () => {
  assert.equal(usable({ start: 0, end: 50 }).ok, true);
});
test('有停顿加标点', () => {
  const r = join([{ start: 0, end: 10, text: 'a' }, { start: 100, end: 110, text: 'b' }]);
  assert.equal(r, 'a，b');
});
test('连续不加标点', () => {
  const r = join([{ start: 0, end: 10, text: 'a' }, { start: 12, end: 20, text: 'b' }]);
  assert.equal(r, 'ab');
});
test('单段原样', () => {
  assert.equal(join([{ start: 0, end: 10, text: 'a' }]), 'a');
});
test('说话时停播放', () => {
  assert.equal(shouldStopPlayback(true), true);
});
test('不说话不停', () => {
  assert.equal(shouldStopPlayback(false), false);
});
