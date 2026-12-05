
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeScan, transition, backoff, fragment } from '../src/ble.mjs';

test('扫描结果合并', () => {
  const r = mergeScan([{ id: 'a' }], [{ id: 'a', rssi: -50 }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].rssi, -50);
});
test('新设备追加', () => {
  const r = mergeScan([{ id: 'a' }], [{ id: 'b' }]);
  assert.equal(r.length, 2);
});
test('重复扫到累加计数', () => {
  const r = mergeScan([{ id: 'a' }], [{ id: 'a' }]);
  assert.equal(r[0].count, 2);
});
test('合法状态迁移', () => {
  assert.equal(transition('scanning', 'connecting').ok, true);
});
test('非法状态迁移被拒', () => {
  assert.equal(transition('idle', 'connected').ok, false);
});
test('连接失败回到 idle', () => {
  assert.equal(transition('connecting', 'idle').ok, true);
});
test('退避递增', () => {
  assert.ok(backoff(2).delayMs > backoff(0).delayMs);
});
test('超过次数放弃', () => {
  assert.equal(backoff(5).giveUp, true);
});
test('退避有上限', () => {
  assert.ok(backoff(10, { maxAttempts: 20 }).delayMs <= 30000);
});
test('按 MTU 分片', () => {
  const f = fragment(Buffer.alloc(25), 20);
  assert.equal(f.length, 2);
});
test('每片不超过载荷', () => {
  const f = fragment(Buffer.alloc(100), 20, { headerBytes: 3 });
  assert.ok(f.every((x) => x.length <= 17));
});
test('小数据一片', () => {
  assert.equal(fragment(Buffer.alloc(5), 100).length, 1);
});
