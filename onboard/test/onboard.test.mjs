
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { step, shouldShow, restore, permPolicy } from '../src/onboard.mjs';

test('下一步推进', () => {
  assert.equal(step([1, 2, 3], 0, 'next').index, 1);
});
test('最后一步完成', () => {
  assert.equal(step([1, 2], 1, 'next').done, true);
});
test('跳过直接完成', () => {
  assert.equal(step([1, 2], 0, 'skip').skipped, true);
});
test('返回上一步', () => {
  assert.equal(step([1, 2], 1, 'back').index, 0);
});
test('第一步返回不越界', () => {
  assert.equal(step([1, 2], 0, 'back').index, 0);
});
test('首次要显示', () => {
  assert.equal(shouldShow(null, { currentVersion: '1.0' }).reason, 'first_time');
});
test('同版本已完成不显示', () => {
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '1.0' }).show, false);
});
test('同主版本小升级不显示', () => {
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '1.2' }).reason, 'same_major');
});
test('大版本升级要显示', () => {
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '2.0' }).show, true);
});
test('非只按主版本时任何变化都显示', () => {
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '1.1', majorOnly: false }).show, true);
});
test('恢复上次位置', () => {
  assert.equal(restore({ lastIndex: 2 }, 5).index, 2);
});
test('位置不超过总数', () => {
  assert.equal(restore({ lastIndex: 99 }, 3).index, 2);
});
test('无记录从头开始', () => {
  assert.equal(restore(null, 3).index, 0);
});
test('被拒过不再请求', () => {
  assert.equal(permPolicy(false, true).reason, 'denied_before');
});
test('问过不再问', () => {
  assert.equal(permPolicy(true, false).reason, 'already_asked');
});
test('首次可以问', () => {
  assert.equal(permPolicy(false, false).ask, true);
});
