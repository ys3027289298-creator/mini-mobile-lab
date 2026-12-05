
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStack, fingerprint, aggregate, isANR, minDetectable } from '../src/crash.mjs';

test('行号被去掉', () => {
  const n = normalizeStack('at foo (a.js:10:5)');
  assert.ok(!n.includes('10:5'));
});
test('十六进制地址被归一', () => {
  assert.equal(normalizeStack('at x@deadbeef'), 'at x@x');
});
test('空白行被过滤', () => {
  assert.equal(normalizeStack('a\n\n  \nb'), 'a\nb');
});
test('指纹稳定', () => {
  assert.equal(fingerprint('a\nb'), fingerprint('a\nb'));
});
test('行号不同指纹相同', () => {
  assert.equal(fingerprint('at f (x.js:1:2)'), fingerprint('at f (x.js:9:9)'));
});
test('不同堆栈指纹不同', () => {
  assert.notEqual(fingerprint('at a'), fingerprint('at b'));
});
test('同指纹聚合计数', () => {
  const r = aggregate([
    { stack: 'at f (x:1:2)', at: 10, device: 'a' },
    { stack: 'at f (x:3:4)', at: 20, device: 'b' },
  ]);
  assert.equal(r.length, 1);
  assert.equal(r[0].count, 2);
  assert.equal(r[0].devices, 2);
});
test('不同指纹分开统计', () => {
  const r = aggregate([{ stack: 'a', at: 1 }, { stack: 'b', at: 2 }]);
  assert.equal(r.length, 2);
});
test('按次数降序', () => {
  const r = aggregate([
    { stack: 'a', at: 1 },
    { stack: 'b', at: 1 }, { stack: 'b', at: 2 },
  ]);
  assert.equal(r[0].count, 2);
});
test('时间范围取最值', () => {
  const r = aggregate([{ stack: 'a', at: 5 }, { stack: 'a', at: 1 }]);
  assert.equal(r[0].first, 1);
  assert.equal(r[0].last, 5);
});
test('ANR 阈值', () => {
  assert.equal(isANR(4999), false);
  assert.equal(isANR(5000), true);
});
test('最小可测时长', () => {
  assert.equal(minDetectable(100), 200);
  assert.equal(minDetectable(0), -1);
});
