
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVersion, compareVersion, bucketOf, inRollout, shouldRollback } from '../src/release.mjs';

test('解析三段版本', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, pre: null });
});
test('解析预发布标记', () => {
  assert.equal(parseVersion('1.0.0-beta').pre, 'beta');
});
test('非法版本返回 null', () => {
  assert.equal(parseVersion('v1.2'), null);
});
test('大版本优先', () => {
  assert.equal(compareVersion('2.0.0', '1.9.9'), 1);
});
test('小版本比较', () => {
  assert.equal(compareVersion('1.10.0', '1.9.0'), 1);
});
test('补丁比较', () => {
  assert.equal(compareVersion('1.0.2', '1.0.1'), 1);
});
test('相同版本为 0', () => {
  assert.equal(compareVersion('1.0.0', '1.0.0'), 0);
});
test('正式版高于预发布', () => {
  assert.equal(compareVersion('1.0.0', '1.0.0-beta'), 1);
});
test('非法版本抛错', () => {
  assert.throws(() => compareVersion('x', '1.0.0'), /bad version/);
});

test('分桶稳定', () => {
  assert.equal(bucketOf('u1'), bucketOf('u1'));
});
test('分桶在范围内', () => {
  const b = bucketOf('u1');
  assert.ok(b >= 0 && b < 100);
});
test('0 灰度不命中', () => {
  assert.equal(inRollout('u1', 0), false);
});
test('100 灰度全命中', () => {
  assert.equal(inRollout('u1', 100), true);
});
test('越界灰度不命中', () => {
  assert.equal(inRollout('u1', 101), false);
});

test('指标正常不回滚', () => {
  assert.equal(shouldRollback({ crashRate: 0.001, launchFail: 0.001 }).rollback, false);
});
test('崩溃率高回滚', () => {
  const r = shouldRollback({ crashRate: 0.05 });
  assert.equal(r.rollback, true);
  assert.deepEqual(r.reasons, ['crash']);
});
test('双指标都超', () => {
  assert.equal(shouldRollback({ crashRate: 0.05, launchFail: 0.5 }).reasons.length, 2);
});
