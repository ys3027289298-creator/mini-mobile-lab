
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBiometric } from '../src/biometric.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('未录入不可用', () => {
  assert.equal(createBiometric().canUse().reason, 'not_enrolled');
});
test('录入后可用', () => {
  const b = createBiometric();
  b.enroll();
  assert.equal(b.canUse().ok, true);
});
test('验证成功', async () => {
  const b = createBiometric();
  b.enroll();
  assert.equal((await b.verify(async () => true)).ok, true);
});
test('验证失败返回剩余次数', async () => {
  const b = createBiometric({ maxAttempt: 3 });
  b.enroll();
  const r = await b.verify(async () => false);
  assert.equal(r.left, 2);
});
test('连续失败达上限锁定', async () => {
  const c = clock();
  const b = createBiometric({ maxAttempt: 2, now: c.now });
  b.enroll();
  await b.verify(async () => false);
  const r = await b.verify(async () => false);
  assert.equal(r.reason, 'locked');
});
test('锁定期间不可用', async () => {
  const c = clock();
  const b = createBiometric({ maxAttempt: 1, now: c.now });
  b.enroll();
  await b.verify(async () => false);
  assert.equal(b.canUse().reason, 'locked');
});
test('锁定到期恢复', async () => {
  const c = clock();
  const b = createBiometric({ maxAttempt: 1, now: c.now });
  b.enroll();
  await b.verify(async () => false);
  c.tick(40000);
  assert.equal(b.canUse().ok, true);
});
test('成功一次清零失败计数', async () => {
  const b = createBiometric({ maxAttempt: 3 });
  b.enroll();
  await b.verify(async () => false);
  await b.verify(async () => true);
  assert.equal(b.state.failures, 0);
});
test('锁定时降级到密码', async () => {
  const c = clock();
  const b = createBiometric({ maxAttempt: 1, now: c.now });
  b.enroll();
  await b.verify(async () => false);
  assert.equal(b.fallback(), 'password');
});
test('未锁时用生物识别', () => {
  const b = createBiometric();
  b.enroll();
  assert.equal(b.fallback(), 'biometric');
});
