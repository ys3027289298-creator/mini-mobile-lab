
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, createDebounce, timeout, suggestTorch, permAction } from '../src/scan.mjs';

test('识别网址', () => {
  assert.equal(parse('https://a.com').type, 'url');
});
test('识别邮箱', () => {
  assert.equal(parse('a@b.com').type, 'email');
});
test('识别纯数字', () => {
  assert.equal(parse('12345678').type, 'number');
});
test('空内容', () => {
  assert.equal(parse('  ').type, 'empty');
});
test('普通文本', () => {
  assert.equal(parse('hello').type, 'text');
});
test('同码短时间重复被跳过', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d('x');
  t = 100;
  assert.equal(d('x').skip, true);
});
test('超过窗口可再扫', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d('x');
  t = 3000;
  assert.equal(d('x').skip, false);
});
test('不同码不跳过', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d('x');
  assert.equal(d('y').skip, false);
});
test('未超时', () => {
  assert.equal(timeout(0, 1000).timedOut, false);
});
test('超时', () => {
  assert.equal(timeout(0, 20000).timedOut, true);
});
test('暗光建议开灯', () => {
  assert.equal(suggestTorch(10).suggest, true);
});
test('亮光不建议', () => {
  assert.equal(suggestTorch(100).suggest, false);
});
test('无亮度数据不建议', () => {
  assert.equal(suggestTorch(null).suggest, false);
});
test('已授权直接扫', () => {
  assert.equal(permAction('granted').action, 'scan');
});
test('永久拒绝去设置', () => {
  assert.equal(permAction('denied_forever').action, 'open_settings');
});
test('拒绝一次再请求', () => {
  assert.equal(permAction('denied_once').action, 'request');
});
