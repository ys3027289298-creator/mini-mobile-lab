
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestFocus, resume, onInterrupt, effective } from '../src/audio.mjs';

test('无占用直接给', () => {
  assert.equal(requestFocus(null, 'music').granted, true);
});
test('自己持有再请求仍给', () => {
  assert.equal(requestFocus('music', 'music').granted, true);
});
test('可混音时都给', () => {
  assert.equal(requestFocus('music', 'nav', { mixable: true }).mixed, true);
});
test('短音压低对方', () => {
  const r = requestFocus('music', 'transient');
  assert.equal(r.duck, 'music');
});
test('长音抢占失败', () => {
  assert.equal(requestFocus('music', 'call').reason, 'busy');
});
test('被抢过的回来继续', () => {
  assert.equal(resume({ wasPlaying: true, position: 42 }).position, 42);
});
test('本来没在播就不恢复', () => {
  assert.equal(resume({ wasPlaying: false }).play, false);
});
test('中断要暂停', () => {
  assert.equal(onInterrupt('pause').action, 'pause');
});
test('压低只降音量可恢复', () => {
  assert.equal(onInterrupt('duck').resume, false);
});
test('未知中断不动', () => {
  assert.equal(onInterrupt('x').action, 'none');
});
test('音量相乘', () => {
  assert.equal(effective(0.5, 0.5), 0.25);
});
test('音量夹在零到一', () => {
  assert.equal(effective(2, 1), 1);
});
