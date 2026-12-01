
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createOfflineQueue,
  createNetState,
  createTtlPolicy,
  estimateSwitches,
  predictSwitches,
  simulateNetState,
  TTL_CLASSES,
} from '../src/network.mjs';

const { 'inventory.query': INV, 'order.create': CREATE, 'order.pay': PAY, 'profile.query': PROFILE, 'share.post': SHARE } = TTL_CLASSES;

// ---------- 原有兼容行为 ----------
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

// ---------- 有效期：按业务语义给上限 ----------
test('读与写的有效期不同，代价来源不同', () => {
  assert.ok(INV < PROFILE);           // 库存比资料更易过时
  assert.ok(PAY < CREATE);            // 支付窗口比下单更短
  assert.equal(SHARE, 0);             // 副作用类别不重放
});
test('调用方 ttlMs 只能收紧不能延长', () => {
  const p = createTtlPolicy();
  assert.equal(p.ttlFor({ kind: 'inventory.query', ttlMs: 10_000 }), 10_000);
  assert.equal(p.ttlFor({ kind: 'inventory.query', ttlMs: 60_000 }), INV);
});
test('未知类别与不可重放类别拒绝入队', () => {
  const q = createOfflineQueue();
  assert.equal(q.push({ kind: 'unknown.write', url: '/x' }).reason, 'not_replayable');
  assert.equal(q.push({ kind: 'share.post', url: '/share' }).reason, 'not_replayable');
});
test('绝对有效期早于类别上限时被采纳', () => {
  const q = createOfflineQueue({ now: () => 1000 });
  const r = q.push({ kind: 'inventory.query', expiresAt: 1000 + 5000 });
  assert.equal(r.expiresAt, 6000);
});
test('入队时冻结有效期，重放前剔除过期项', async () => {
  let t = 0;
  const q = createOfflineQueue({ now: () => t });
  q.push({ kind: 'inventory.query', key: 'inv-1', url: '/inv', ttlMs: 10_000 });
  q.push({ kind: 'profile.query', url: '/me' });
  t = 11_000;
  const sent = [];
  const r = await q.flush(async (i) => { sent.push(i.url); });
  assert.deepEqual(sent, ['/me']);
  assert.equal(r.expired, 1);
  // 过期项已被剔除，再入队只剩新项
  q.push({ kind: 'profile.query', url: '/me2' });
  assert.equal(q.size(), 1);
});
test('发送过程中时间推进也会剔除过期项', async () => {
  let t = 0;
  const q = createOfflineQueue({ now: () => t });
  q.push({ kind: 'order.create', key: 'c', ttlMs: 5000 });
  q.push({ kind: 'order.pay', key: 'p', ttlMs: 5000 });
  const sent = [];
  const r = await q.flush(async (i) => {
    sent.push(i.key);
    t += 6000; // 发完第一项时间已越过第二项的有效期
  });
  assert.deepEqual(sent, ['c']);
  assert.equal(r.expired, 1);
});

// ---------- 依赖 ----------
test('重复入队已成功的 key 视为重复', async () => {
  const q = createOfflineQueue();
  q.push({ kind: 'order.create', key: 'c' });
  await q.flush(async () => {});
  assert.equal(q.push({ kind: 'order.create', key: 'c' }).reason, 'duplicate');
});
test('后向依赖：只有前提完成后才发', async () => {
  const q = createOfflineQueue();
  q.push({ kind: 'order.create', key: 'c', url: '/create' });
  const pay = q.push({ kind: 'order.pay', key: 'p', url: '/pay', dependsOn: 'c' });
  assert.equal(pay.ok, true);
  const calls = [];
  await q.flush(async (i) => { calls.push(i.url); });
  assert.deepEqual(calls, ['/create', '/pay']);
});
test('前向依赖：依赖先入队后出现也能连上', () => {
  const q = createOfflineQueue();
  const pay = q.push({ kind: 'order.pay', key: 'p', dependsOn: 'c' });
  assert.equal(pay.ok, true);
  const create = q.push({ kind: 'order.create', key: 'c' });
  assert.equal(create.ok, true);
  assert.equal(q.stats().dependencyEdges, 1);
});
test('前向依赖关闭时后出现的前提被拒', () => {
  const q = createOfflineQueue({ allowForwardDeps: false });
  assert.equal(q.push({ kind: 'order.pay', key: 'p', dependsOn: 'c' }).reason, 'unknown_dependency');
});
test('依赖 gauntlet：乱序入队仍按依赖执行', async () => {
  const q = createOfflineQueue();
  q.push({ kind: 'order.pay', key: 'p', dependsOn: 'c' });
  q.push({ kind: 'order.create', key: 'c' });
  const order = [];
  await q.flush(async (i) => { order.push(i.key); });
  assert.deepEqual(order, ['c', 'p']);
});
test('前提失败时依赖方不越过它', async () => {
  const q = createOfflineQueue();
  q.push({ kind: 'order.create', key: 'c', url: '/create' });
  q.push({ kind: 'order.pay', key: 'p', url: '/pay', dependsOn: 'c' });
  let down = true;
  const calls = [];
  const r = await q.flush(async (i) => {
    calls.push(i.url);
    if (down) throw new Error('down');
  });
  assert.deepEqual(calls, ['/create']);
  assert.equal(r.failed, true);
  assert.equal(q.size(), 2);
});
test('依赖数量有上限，超限拒绝', () => {
  const q = createOfflineQueue({ maxDeps: 2 });
  q.push({ kind: 'order.create', key: 'a' });
  q.push({ kind: 'order.create', key: 'b' });
  q.push({ kind: 'order.create', key: 'c' });
  assert.equal(q.push({ kind: 'order.pay', dependsOn: ['a', 'b', 'c'] }).reason, 'too_many_dependencies');
});
test('前提过期时依赖方被连带剔除记为 blocked', async () => {
  let t = 0;
  const q = createOfflineQueue({ now: () => t });
  q.push({ kind: 'inventory.query', key: 'base', url: '/base', ttlMs: 15_000 }); // 前提，15s
  q.push({ kind: 'profile.query', url: '/me', dependsOn: 'base' });              // 依赖方，24h
  t = 16_000;
  const r = await q.flush(async () => {});
  assert.equal(r.expired, 1);   // base 自身过期
  assert.equal(r.blocked, 1);   // /me 没过期，但前提没了，不能带着空前提重放
  assert.equal(q.size(), 0);
});
test('依赖表达的成本可统计', () => {
  const q = createOfflineQueue();
  q.push({ kind: 'order.create', key: 'a' });
  q.push({ kind: 'order.pay', dependsOn: 'a' });
  q.push({ kind: 'order.pay', dependsOn: 'a' });
  const s = q.stats();
  assert.equal(s.size, 3);
  assert.equal(s.dependencyEdges, 2);
  // 重放后依赖边清零，内存回落
});

// ---------- 阈值 ----------
test('反应窗口 = 阈值 × 探测间隔', () => {
  const n = createNetState({ failThreshold: 3, probeMs: 3000 });
  assert.equal(n.reactionMs, 9000);
  assert.equal(n.recoveryMs, 6000);
});
test('阈值非法抛错', () => {
  assert.throws(() => createNetState({ failThreshold: 0 }), /integer/);
  assert.throws(() => createNetState({ probeMs: 0 }), /probeMs/);
});
test('切换次数只在状态变化时递增', () => {
  const n = createNetState({ failThreshold: 3, okThreshold: 2 });
  for (const ok of [true, false, false, false, false, true, true, true]) n.report(ok);
  assert.equal(n.transitions, 2);
  assert.equal(n.state, 'online');
});
test('同一抖动序列两次结果完全一致', () => {
  const seq = [false, false, false, true, false, false, false, true, true, false, true, true];
  const a = simulateNetState(seq, { failThreshold: 3, okThreshold: 2 });
  const b = simulateNetState(seq, { failThreshold: 3, okThreshold: 2 });
  assert.deepEqual(a, b);
  assert.equal(a.transitions, 2);
});
test('抖动幅度不够不切换', () => {
  const seq = Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? false : true));
  const r = simulateNetState(seq, { failThreshold: 3, okThreshold: 2 });
  assert.equal(r.transitions, 0);
});

// ---------- 预测与模拟一致（误差 0） ----------
test('predictSwitches 与状态机一致', () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  for (let i = 0; i < 200; i++) {
    const seq = Array.from({ length: 40 }, () => rand() < 0.4);
    const opts = { failThreshold: 1 + (i % 5), okThreshold: 1 + (i % 4) };
    assert.equal(predictSwitches(seq, opts), simulateNetState(seq, opts).transitions);
  }
});
test('周期抖动：估计与实际模拟一致', () => {
  for (const b of [1, 3, 5, 8, 12]) for (const g of [1, 2, 4, 7]) {
    for (const cycles of [1, 3, 6]) {
      const opts = { failThreshold: 3, okThreshold: 2, probeMs: 3000 };
      const seq = [];
      for (let c = 0; c < cycles; c++) seq.push(...Array(b).fill(false), ...Array(g).fill(true));
      const sim = simulateNetState(seq, opts).transitions;
      const est = estimateSwitches({ burstMs: b * 3000, goodMs: g * 3000, ...opts, cycles });
      assert.equal(est.total, sim, `b=${b} g=${g} cycles=${cycles}`);
    }
  }
});
