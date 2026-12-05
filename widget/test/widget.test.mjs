
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshBudget, render, deepLink, freshness } from '../src/widget.mjs';

test('预算够用', () => {
  assert.equal(refreshBudget({ systemLimit: 100, used: 10, intervalMs: 5 }).ok, true);
});
test('预算算最大次数', () => {
  assert.equal(refreshBudget({ systemLimit: 100, used: 10, intervalMs: 5 }).maxCalls, 18);
});
test('预算用完', () => {
  assert.equal(refreshBudget({ systemLimit: 10, used: 10, intervalMs: 5 }).ok, false);
});
test('非法间隔', () => {
  assert.equal(refreshBudget({ systemLimit: 10, used: 0, intervalMs: 0 }).reason, 'bad_interval');
});
test('占位符替换', () => {
  assert.equal(render('a{{x}}b', { x: 1 }), 'a1b');
});
test('缺值给空串', () => {
  assert.equal(render('a{{y}}b', {}), 'ab');
});
test('null 也给空串', () => {
  assert.equal(render('{{y}}', { y: null }), '');
});
test('无占位符原样', () => {
  assert.equal(render('abc', {}), 'abc');
});
test('深链无参数', () => {
  assert.equal(deepLink('app://x'), 'app://x');
});
test('深链带参数并编码', () => {
  assert.ok(deepLink('app://x', { a: '1 2' }).includes('a=1%202'));
});
test('跳过空参数', () => {
  assert.equal(deepLink('app://x', { a: undefined }), 'app://x');
});
test('新数据不过期', () => {
  assert.equal(freshness(1000, 2000).stale, false);
});
test('旧数据过期', () => {
  assert.equal(freshness(0, 3600000).stale, true);
});
test('未来时间按 0 处理', () => {
  assert.equal(freshness(5000, 1000).age, 0);
});
