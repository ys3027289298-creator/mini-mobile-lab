
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPermission, requestAll } from '../src/permission.mjs';

test('初始 unknown', () => {
  assert.equal(createPermission().status('cam'), 'unknown');
});
test('同意后 granted', () => {
  const p = createPermission();
  assert.equal(p.request('cam', 'yes').status, 'granted');
});
test('拒绝后 denied', () => {
  const p = createPermission();
  assert.equal(p.request('cam', 'no').status, 'denied');
});
test('已授权跳过申请', () => {
  const p = createPermission();
  p.request('cam', 'yes');
  assert.equal(p.request('cam', 'no').skipped, true);
});
test('二次拒绝变 blocked', () => {
  const p = createPermission();
  p.request('cam', 'no');
  assert.equal(p.denyTwice('cam'), 'blocked');
});
test('blocked 必须去设置页', () => {
  const p = createPermission();
  p.request('cam', 'no'); p.denyTwice('cam');
  assert.equal(p.request('cam', 'yes').mustSettings, true);
});
test('重置回 unknown', () => {
  const p = createPermission();
  p.request('cam', 'yes');
  p.reset('cam');
  assert.equal(p.status('cam'), 'unknown');
});
test('批量全部同意', async () => {
  const p = createPermission();
  const r = await requestAll(p, ['a', 'b'], async () => 'yes');
  assert.equal(r.allGranted, true);
});
test('批量有拒绝则汇总失败', async () => {
  const p = createPermission();
  const r = await requestAll(p, ['a', 'b'], async (x) => (x === 'a' ? 'yes' : 'no'));
  assert.equal(r.allGranted, false);
  assert.equal(r.results.length, 2);
});
test('批量跳过已授权', async () => {
  const p = createPermission();
  p.request('a', 'yes');
  let asked = 0;
  await requestAll(p, ['a', 'b'], async () => { asked++; return 'yes'; });
  assert.equal(asked, 1);
});
