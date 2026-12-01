
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineQueue, createNetState } from '../src/network.mjs';

test('入队', () => {
  const q = createOfflineQueue();
  assert.equal(q.push({ url: '/a' }).ok, true);
  assert.equal(q.size(), 1);
});
test('同 key 去重', () => {
  const q = createOfflineQueue();
  q.push({ key: 'k', url: '/a' });
  assert.equal(q.push({ key: 'k', url: '/a' }).reason, 'duplicate');
});
test('队列满拒绝', () => {
  const q = createOfflineQueue({ max: 2 });
  q.push({ url: 1 }); q.push({ url: 2 });
  assert.equal(q.push({ url: 3 }).reason, 'full');
});
test('离线时不冲洗', async () => {
  const q = createOfflineQueue();
  q.push({ url: '/a' });
  q.setOnline(false);
  assert.deepEqual(await q.flush(async () => {}), { sent: 0, left: 1 });
});
test('在线时按序冲洗', async () => {
  const q = createOfflineQueue();
  q.push({ url: 1 }); q.push({ url: 2 });
  const sent = [];
  const r = await q.flush(async (i) => { sent.push(i.url); });
  assert.deepEqual(sent, [1, 2]);
  assert.equal(r.sent, 2);
});
test('失败保留队头', async () => {
  const q = createOfflineQueue();
  q.push({ url: 1 }); q.push({ url: 2 });
  const r = await q.flush(async () => { throw new Error('net'); });
  assert.equal(r.sent, 0);
  assert.equal(q.peek().url, 1);
});

test('初始在线', () => {
  assert.equal(createNetState().state, 'online');
});
test('连续失败判离线', () => {
  const n = createNetState({ failThreshold: 3 });
  n.report(false); n.report(false);
  assert.equal(n.state, 'online');
  assert.equal(n.report(false), 'offline');
});
test('连续成功恢复在线', () => {
  const n = createNetState({ failThreshold: 1, okThreshold: 2 });
  n.report(false);
  n.report(true);
  assert.equal(n.state, 'offline');
  assert.equal(n.report(true), 'online');
});
test('成功一次清空失败计数', () => {
  const n = createNetState({ failThreshold: 2 });
  n.report(false); n.report(true); n.report(false);
  assert.equal(n.state, 'online');
});
