
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquire, release, expire, rank } from '../src/wake.mjs';

test('空闲时能拿到锁', () => {
  assert.equal(acquire([], { tag: 'screen' }).ok, true);
});
test('独占锁被占时拒绝', () => {
  assert.equal(acquire([{ tag: 'a' }], { tag: 'b', exclusive: true }).reason, 'busy');
});
test('已有独占锁时拒绝新的', () => {
  assert.equal(acquire([{ tag: 'a', exclusive: true }], { tag: 'b' }).reason, 'exclusive_held');
});
test('释放按标签', () => {
  assert.equal(release([{ tag: 'a' }, { tag: 'b' }], 'a').locks.length, 1);
});
test('释放不存在的返回假', () => {
  assert.equal(release([], 'a').ok, false);
});
test('超时回收', () => {
  assert.equal(expire([{ tag: 'a', at: 0 }], 99999999).expired, 1);
});
test('未超时保留', () => {
  assert.equal(expire([{ tag: 'a', at: 0 }], 1000).kept.length, 1);
});
test('屏幕锁优先级最高', () => {
  assert.ok(rank('screen').rank > rank('network').rank);
});
test('未知标签最低', () => {
  assert.equal(rank('x').rank, 0);
});
