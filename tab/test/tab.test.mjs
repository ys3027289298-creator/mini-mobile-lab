
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTabs, switchTo } from '../src/tab.mjs';

test('打开标签', () => {
  const t = createTabs();
  assert.equal(t.open('a').existed, false);
});
test('重复打开不重复加', () => {
  const t = createTabs();
  t.open('a');
  assert.equal(t.open('a').existed, true);
  assert.equal(t.count, 1);
});
test('超上限被拒并建议关哪个', () => {
  const t = createTabs({ maxTabs: 1 });
  t.open('a');
  assert.equal(t.open('b').reason, 'too_many');
  assert.equal(t.open('b').shouldClose, 'a');
});
test('关闭标签', () => {
  const t = createTabs();
  t.open('a');
  assert.equal(t.close('a'), true);
  assert.equal(t.count, 0);
});
test('关不存在的返回 false', () => {
  assert.equal(createTabs().close('x'), false);
});
test('缓存页保留状态', () => {
  const t = createTabs();
  t.open('a', { cache: true });
  assert.equal(t.shouldKeepState('a'), true);
});
test('非缓存页不保留', () => {
  const t = createTabs();
  t.open('a', { cache: false });
  assert.equal(t.shouldKeepState('a'), false);
});
test('关闭后不保留状态', () => {
  const t = createTabs();
  t.open('a');
  t.close('a');
  assert.equal(t.shouldKeepState('a'), false);
});

test('角标数字', () => {
  assert.equal(createTabs().badge('a', 5).text, '5');
});
test('角标超 99 显示加号', () => {
  assert.equal(createTabs().badge('a', 100).text, '99+');
});
test('零角标不显示', () => {
  assert.equal(createTabs().badge('a', 0).has, false);
});

test('缓存页瞬时切换', () => {
  assert.equal(switchTo('a', true).instant, true);
});
test('新页需加载', () => {
  assert.equal(switchTo('a', false).needLoad, true);
});
