
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { write, sensitive, push, read } from '../src/clipboard.mjs';

test('写入多格式', () => {
  assert.equal(write({ 'text/plain': 'a', 'text/html': '<b>a</b>' }).formats.length, 2);
});
test('空内容被拒', () => {
  assert.equal(write({}).reason, 'empty');
});
test('密码框拦截', () => {
  assert.equal(sensitive({ secureField: true }).reason, 'secure_field');
});
test('普通输入框放行', () => {
  assert.equal(sensitive({}).block, false);
});
test('连续相同内容合并', () => {
  assert.equal(push([{ text: 'a' }], { text: 'a' }).merged, true);
});
test('不同内容新增', () => {
  assert.equal(push([{ text: 'a' }], { text: 'b' }).history.length, 2);
});
test('超过上限截断', () => {
  const h = Array.from({ length: 3 }, (_, i) => ({ text: String(i) }));
  assert.equal(push(h, { text: 'x' }, { limit: 3 }).history.length, 3);
});
test('按目标格式读取', () => {
  const e = { formats: { 'text/html': '<b>a</b>', 'text/plain': 'a' } };
  assert.equal(read(e, ['text/plain']).value, 'a');
});
test('不支持时返回空', () => {
  assert.equal(read({ formats: {} }, ['image/png']).format, null);
});
