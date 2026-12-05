
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersion, policy, inRollout, verifyPackage } from '../src/update.mjs';

test('版本比较小', () => {
  assert.equal(compareVersion('1.2.3', '1.2.4'), -1);
});
test('版本比较大', () => {
  assert.equal(compareVersion('2.0', '1.9.9'), 1);
});
test('版本相同', () => {
  assert.equal(compareVersion('1.0', '1.0.0'), 0);
});

test('已是最新', () => {
  assert.equal(policy({ current: '1.0', latest: '1.0', minSupported: '0.9' }).action, 'none');
});
test('低于最低支持强制更新', () => {
  assert.equal(policy({ current: '0.8', latest: '1.0', minSupported: '0.9' }).action, 'force');
});
test('可选更新', () => {
  assert.equal(policy({ current: '0.9', latest: '1.0', minSupported: '0.9' }).action, 'optional');
});

test('灰度 0 不命中', () => {
  assert.equal(inRollout('d1', 0), false);
});
test('灰度 100 全命中', () => {
  assert.equal(inRollout('d1', 100), true);
});
test('同设备结果稳定', () => {
  assert.equal(inRollout('dev-42', 50), inRollout('dev-42', 50));
});

test('包校验通过', () => {
  assert.equal(verifyPackage({ size: 10, expectedSize: 10, digest: 'a', expectedDigest: 'a' }).ok, true);
});
test('大小不符', () => {
  assert.ok(verifyPackage({ size: 9, expectedSize: 10, digest: 'a', expectedDigest: 'a' }).issues.includes('size_mismatch'));
});
test('摘要不符', () => {
  assert.ok(verifyPackage({ size: 10, expectedSize: 10, digest: 'b', expectedDigest: 'a' }).issues.includes('digest_mismatch'));
});
