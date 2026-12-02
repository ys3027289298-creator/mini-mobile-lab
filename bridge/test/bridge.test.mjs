
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBridge, createRegistry } from '../src/bridge.mjs';

test('正常返回', async () => {
  const b = createBridge();
  const p = b.call('getVersion', {}, (msg) => { b.resolve(msg.id, { v: '1.0' }); });
  assert.deepEqual(await p, { v: '1.0' });
});
test('原生错误被转换', async () => {
  const b = createBridge();
  const p = b.call('fail', {}, (msg) => { b.reject(msg.id, { code: 'DENIED', message: 'no' }); });
  await assert.rejects(() => p, (e) => e.code === 'DENIED');
});
test('超时拒绝', async () => {
  const b = createBridge({ timeoutMs: 20 });
  await assert.rejects(() => b.call('slow', {}, () => {}), (e) => e.code === 'TIMEOUT');
});
test('发送抛错立即拒绝', async () => {
  const b = createBridge();
  await assert.rejects(() => b.call('x', {}, () => { throw new Error('send failed'); }));
});
test('完成后无挂起', async () => {
  const b = createBridge();
  const p = b.call('x', {}, (m) => b.resolve(m.id, 1));
  await p;
  assert.equal(b.pendingCount(), 0);
});
test('未知 id 回调返回 false', () => {
  assert.equal(createBridge().resolve(999, {}), false);
});
test('并发调用互不干扰', async () => {
  const b = createBridge();
  const arr = [1, 2, 3].map((n) => b.call('m' + n, {}, (msg) => setTimeout(() => b.resolve(msg.id, n), 5)));
  assert.deepEqual(await Promise.all(arr), [1, 2, 3]);
});

test('注册别名', () => {
  const r = createRegistry();
  assert.equal(r.register('version', 'getVersion').ok, true);
  assert.equal(r.resolve('version'), 'getVersion');
});
test('重复注册被拒', () => {
  const r = createRegistry();
  r.register('a', 'x');
  assert.equal(r.register('a', 'y').reason, 'duplicate');
});
test('未注册返回 null', () => {
  assert.equal(createRegistry().resolve('nope'), null);
});
