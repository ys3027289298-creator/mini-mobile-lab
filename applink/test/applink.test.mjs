
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, valid, fallback, versioned } from '../src/applink.mjs';

test('正常深链解析', () => {
  const r = parse('myapp://home/detail?id=1');
  assert.equal(r.host, 'home');
});
test('带参数解析', () => {
  assert.equal(parse('myapp://a?x=1').params.x, '1');
});
test('无路径给根', () => {
  assert.equal(parse('myapp://a').path, '/');
});
test('参数解码', () => {
  assert.equal(parse('myapp://a?n=%E4%BD%A0').params.n, '你');
});
test('缺协议头无效', () => {
  assert.equal(parse('nope').reason, 'bad_format');
});
test('必填都齐', () => {
  assert.equal(valid({ params: { from: 'a', v: '1' } }).ok, true);
});
test('缺必填给出清单', () => {
  assert.deepEqual(valid({ params: {} }).missing, ['from', 'v']);
});
test('有效链直接进应用', () => {
  assert.equal(fallback({ ok: true }, 's').target, 'app');
});
test('无效链去商店', () => {
  assert.equal(fallback({ ok: false }, 's').target, 'store');
});
test('版本够支持', () => {
  assert.equal(versioned({}, '1.10', '1.9').supported, true);
});
test('版本低不支持', () => {
  assert.equal(versioned({}, '1.2', '1.9').supported, false);
});
