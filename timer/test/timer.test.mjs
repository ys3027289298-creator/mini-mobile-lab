
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tick, compensate, createRegistry, display } from '../src/timer.mjs';

test('正常倒计时', () => {
  assert.equal(tick(1000, 200).remaining, 800);
});
test('归零标记完成', () => {
  assert.equal(tick(1000, 2000).done, true);
});
test('暂停不减少', () => {
  assert.equal(tick(1000, 500, { paused: true }).remaining, 1000);
});
test('不会出现负数', () => {
  assert.equal(tick(100, 999).remaining, 0);
});
test('后台补偿按真实时间', () => {
  assert.equal(compensate(0, 3000, 5000).remaining, 2000);
});
test('后台已超时直接完成', () => {
  assert.equal(compensate(0, 9000, 5000).done, true);
});
test('多实例互不干扰', () => {
  const r = createRegistry();
  r.start('a', 1000, 0);
  r.start('b', 2000, 0);
  assert.equal(r.size, 2);
});
test('同 id 不能重复启动', () => {
  const r = createRegistry();
  r.start('a', 1000, 0);
  assert.equal(r.start('a', 1000, 0).reason, 'exists');
});
test('停止后移除', () => {
  const r = createRegistry();
  r.start('a', 1000, 0);
  assert.equal(r.stop('a').ok, true);
});
test('显示向上取整秒', () => {
  assert.equal(display(1500).seconds, 2);
});
test('显示分钟与秒', () => {
  assert.equal(display(65000).minutes, 1);
});
