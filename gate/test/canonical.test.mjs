import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalString, fnv1a } from '../src/canonical.mjs';

test('键顺序不同的同一对象序列化一致', () => {
  assert.equal(canonicalString({ a: 1, b: 2 }), canonicalString({ b: 2, a: 1 }));
});
test('数组顺序保留', () => {
  assert.notEqual(canonicalString([1, 2]), canonicalString([2, 1]));
});
test('同一个输入得到同一个哈希', () => {
  assert.equal(fnv1a('card-1|a5|gate-1'), fnv1a('card-1|a5|gate-1'));
});
test('不同输入哈希不同', () => {
  assert.notEqual(fnv1a('a'), fnv1a('b'));
});
