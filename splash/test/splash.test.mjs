
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldHide, preload, progressOf, fadeOutMs } from '../src/splash.mjs';

test('未到最短时间不隐藏', () => {
  assert.equal(shouldHide({ elapsedMs: 100, minShowMs: 500, preloadDone: true, maxWaitMs: 5000 }).hide, false);
});
test('到最短时间且加载完成则隐藏', () => {
  assert.equal(shouldHide({ elapsedMs: 600, minShowMs: 500, preloadDone: true, maxWaitMs: 5000 }).reason, 'ready');
});
test('超时强制隐藏', () => {
  assert.equal(shouldHide({ elapsedMs: 6000, minShowMs: 500, preloadDone: false, maxWaitMs: 5000 }).reason, 'timeout');
});
test('加载未完成且未超时不隐藏', () => {
  assert.equal(shouldHide({ elapsedMs: 600, minShowMs: 500, preloadDone: false, maxWaitMs: 5000 }).hide, false);
});

test('全部成功', async () => {
  const r = await preload([async () => 1, async () => 2]);
  assert.equal(r.ok, true);
});
test('部分失败默认不阻塞', async () => {
  const r = await preload([async () => 1, async () => { throw new Error('x'); }]);
  assert.equal(r.ok, true);
  assert.equal(r.failed, 1);
});
test('failFast 时失败即不通过', async () => {
  const r = await preload([async () => { throw new Error('x'); }], { failFast: true });
  assert.equal(r.ok, false);
});
test('空任务全通过', async () => {
  assert.equal((await preload([])).ok, true);
});

test('进度过半', () => {
  assert.equal(progressOf(2, 4), 0.5);
});
test('零任务视为完成', () => {
  assert.equal(progressOf(0, 0), 1);
});
test('不超过 1', () => {
  assert.equal(progressOf(5, 4), 1);
});

test('普通淡出时长', () => {
  assert.equal(fadeOutMs(false), 200);
});
test('减少动效时立即消失', () => {
  assert.equal(fadeOutMs(true), 0);
});
