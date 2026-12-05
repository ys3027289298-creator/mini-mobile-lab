
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeScan, transition, pickProfile, retryPlan } from '../src/cast.mjs';

test('设备合并', () => {
  const r = mergeScan([{ id: 'a' }], [{ id: 'a', name: 'TV' }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].name, 'TV');
});
test('新设备追加', () => {
  assert.equal(mergeScan([{ id: 'a' }], [{ id: 'b' }]).length, 2);
});
test('重复发现计数', () => {
  assert.equal(mergeScan([{ id: 'a' }], [{ id: 'a' }])[0].seen, 2);
});
test('合法状态迁移', () => {
  assert.equal(transition('searching', 'connecting').ok, true);
});
test('非法状态迁移', () => {
  assert.equal(transition('idle', 'connected').ok, false);
});
test('连接失败回 idle', () => {
  assert.equal(transition('connecting', 'idle').ok, true);
});
test('高带宽选 4k', () => {
  assert.equal(pickProfile(30).name, '4k');
});
test('中等带宽选 1080p', () => {
  assert.equal(pickProfile(10).name, '1080p');
});
test('低带宽选 480p', () => {
  assert.equal(pickProfile(2).name, '480p');
});
test('极低带宽给最低档', () => {
  assert.equal(pickProfile(0.1).name, 'lowest');
});
test('重连退避递增', () => {
  assert.ok(retryPlan(2).delayMs > retryPlan(0).delayMs);
});
test('超过次数放弃', () => {
  assert.equal(retryPlan(5).giveUp, true);
});
