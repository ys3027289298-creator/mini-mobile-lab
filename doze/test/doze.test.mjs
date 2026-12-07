
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inDoze, allowlisted, defer, canWake } from '../src/doze.mjs';

test('充电中不休眠', () => {
  assert.equal(inDoze({ charging: true }).reason, 'charging');
});
test('亮屏不休眠', () => {
  assert.equal(inDoze({ screenOn: true }).reason, 'screen_on');
});
test('运动中不休眠', () => {
  assert.equal(inDoze({ moving: true }).reason, 'moving');
});
test('静止离线睡眠', () => {
  assert.equal(inDoze({}).doze, true);
});
test('在白名单内', () => {
  assert.equal(allowlisted('a', ['a']).allowed, true);
});
test('不在白名单', () => {
  assert.equal(allowlisted('b', ['a']).allowed, false);
});
test('有维护窗口可延后', () => {
  assert.equal(defer({}, { start: 100 }).defer, true);
});
test('无窗口不延后', () => {
  assert.equal(defer({}, null).reason, 'no_window');
});
test('闹钟可唤醒', () => {
  assert.equal(canWake('alarm').wake, true);
});
test('普通任务不能唤醒', () => {
  assert.equal(canWake('sync').wake, false);
});
