
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PUSH_POLICY,
  CTR_HALF_LIFE_MS,
  HOUR,
  MINUTE,
  SECOND,
  ttlForType,
  withExpiry,
  isExpired,
  backoffDelayMs,
  createTokenBucket,
  createTieredRateLimiter,
  createResilientPushQueue,
} from '../src/resilience.mjs';

function clock() {
  let t = 0;
  return { now: () => t, tick: (ms) => { t += ms; }, set: (ms) => { t = ms; } };
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const NO_JITTER_POLICY = {
  ...PUSH_POLICY,
  retry: { ...PUSH_POLICY.retry, jitter: 'none', baseMs: SECOND, maxDelayMs: 60 * SECOND, maxAttempts: 8 },
};

// ---------- 三个关键数与 TTL 表 ----------

test('三个关键数按事故口径固化', () => {
  // 限流分级阈值：贴厂商 500/s 悬崖打九折
  assert.equal(PUSH_POLICY.vendorHardCapPerSec, 500);
  assert.equal(PUSH_POLICY.rateTiers.normal, 450);
  assert.equal(PUSH_POLICY.rateTiers.degrade, 250);
  assert.equal(PUSH_POLICY.rateTiers.halfOpenProbe, 50);
  // 重试最大排队延迟：退避上限 60s
  assert.equal(PUSH_POLICY.retry.maxDelayMs, 60_000);
  assert.equal(PUSH_POLICY.retry.baseMs, 1_000);
  assert.ok(PUSH_POLICY.retry.maxAttempts >= 5);
  // 过期时间按业务分：营销 2h（题目给定半衰期），交易是小时级
  assert.equal(CTR_HALF_LIFE_MS.marketing, 2 * HOUR);
  assert.ok(CTR_HALF_LIFE_MS.transactional >= 6 * HOUR);
  assert.ok(CTR_HALF_LIFE_MS.transactional <= 24 * HOUR);
  assert.ok(CTR_HALF_LIFE_MS.security < HOUR);
});

test('TTL = 该类型点击率半衰期，未知类型必须显式给 ttlMs', () => {
  assert.equal(ttlForType('marketing'), 2 * HOUR);
  assert.equal(ttlForType('transactional'), 12 * HOUR);
  assert.throws(() => ttlForType('unknown'), /未知消息类型/);
  const msg = withExpiry({ id: 1, type: 'marketing' }, { now: () => 1_000_000 });
  assert.equal(msg.createdAt, 1_000_000);
  assert.equal(msg.expiresAt, 1_000_000 + 2 * HOUR);
});

test('expiresAt 入队冻结，重试不延长；过期判定含边界', () => {
  const msg = withExpiry({ id: 1, type: 'security' }, { now: () => 0 });
  assert.equal(msg.expiresAt, 30 * MINUTE);
  assert.equal(isExpired(msg, 30 * MINUTE - 1), false);
  assert.equal(isExpired(msg, 30 * MINUTE), true);
  assert.equal(isExpired(null, 0), false);
});

// ---------- 退避 ----------

test('指数退避序列与 60s 上限', () => {
  assert.equal(backoffDelayMs(0, { jitter: 'none' }), 1_000);
  assert.equal(backoffDelayMs(1, { jitter: 'none' }), 2_000);
  assert.equal(backoffDelayMs(2, { jitter: 'none' }), 4_000);
  assert.equal(backoffDelayMs(3, { jitter: 'none' }), 8_000);
  assert.equal(backoffDelayMs(4, { jitter: 'none' }), 16_000);
  assert.equal(backoffDelayMs(5, { jitter: 'none' }), 32_000);
  assert.equal(backoffDelayMs(6, { jitter: 'none' }), 60_000); // 1s*2^6=64s 被 cap 到 60s
  assert.equal(backoffDelayMs(9, { jitter: 'none' }), 60_000);
});

test('抖动退避始终落在 [0, 上限]，equal jitter 区间正确', () => {
  const rng = lcg(123);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const d = backoffDelayMs(attempt, { jitter: 'full', rng });
    assert.ok(d >= 0 && d <= 60_000);
  }
  assert.equal(backoffDelayMs(0, { jitter: 'equal', rng: () => 0 }), 500);
  assert.equal(backoffDelayMs(0, { jitter: 'equal', rng: () => 1 }), 1_000);
});

// ---------- 令牌桶 ----------

test('令牌桶：初始满桶、耗尽后按速率补令牌', () => {
  const b = createTokenBucket({ ratePerSec: 10, burst: 10, now: () => 0 });
  for (let i = 0; i < 10; i += 1) assert.equal(b.tryTake(1, 0), true);
  assert.equal(b.tryTake(1, 0), false);
  assert.equal(b.tryTake(1, 100), true); // 0.1s × 10/s = 1 个令牌
  assert.equal(b.tryTake(1, 100), false);
  assert.equal(b.tryTake(1, 1100), true); // 再等 1s
});

test('令牌桶换档时把存量令牌夹到新突发容量', () => {
  const b = createTokenBucket({ ratePerSec: 450, burst: 450, now: () => 0 });
  assert.equal(b.tryTake(450, 0), true);
  b.setRate(0, 0);
  assert.equal(b.rate, 0);
  assert.equal(b.tryTake(1, 1000), false);
});

// ---------- 分级限流器状态机 ----------

test('限流器初始 L0=450/s', () => {
  const L = createTieredRateLimiter({ now: () => 0 });
  assert.equal(L.state(), 'normal');
  assert.equal(L.rate(), 450);
  let taken = 0;
  while (L.tryTake(1, 0)) taken += 1;
  assert.equal(taken, 450); // 突发桶 = 速率
});

test('轻度限流信号 → L1 收敛 250/s；健康 30s → 回 L0', () => {
  const L = createTieredRateLimiter({ now: () => 0 });
  L.report({ total: 1000, rateLimited: 20, failed: 20, at: 10_000 }); // 2% > 1%
  assert.equal(L.state(), 'degrade');
  assert.equal(L.rate(), 250);
  L.report({ total: 250, rateLimited: 0, failed: 0, at: 40_000 }); // 触发事件已滑出 30s 健康窗
  assert.equal(L.state(), 'normal');
  assert.equal(L.rate(), 450);
});

test('严重失败 → L2 熔断 0 → 冷却后半开 50 → 再失败重开 → 健康爬坡恢复', () => {
  const L = createTieredRateLimiter({ now: () => 0 });
  L.report({ total: 100, rateLimited: 25, failed: 25, at: 0 }); // 失败率 25% ≥ 20%
  assert.equal(L.state(), 'open');
  assert.equal(L.rate(), 0);

  L.report({ total: 0, at: 29_000 });
  assert.equal(L.state(), 'open'); // 冷却未到
  L.report({ total: 0, at: 30_000 });
  assert.equal(L.state(), 'half_open');
  assert.equal(L.rate(), 50);

  L.report({ total: 50, failed: 1, at: 31_000 }); // 探测仍失败 → 重新熔断
  assert.equal(L.state(), 'open');
  assert.equal(L.rate(), 0);

  L.report({ total: 0, at: 61_000 }); // 新一轮 30s 冷却
  assert.equal(L.state(), 'half_open');
  L.report({ total: 50, at: 92_000 }); // 连续健康 31s → 降回 L1
  assert.equal(L.state(), 'degrade');
  assert.equal(L.rate(), 250);
  L.report({ total: 250, at: 123_000 }); // 再健康 31s → L0
  assert.equal(L.state(), 'normal');
  assert.equal(L.rate(), 450);
});

test('偶发瞬时失败（0.5%）不会触发熔断', () => {
  const L = createTieredRateLimiter({ now: () => 0 });
  for (let t = 0; t < 60; t += 1) {
    L.report({ total: 450, rateLimited: 0, failed: 2, at: t * 1000 });
  }
  assert.equal(L.state(), 'normal');
  assert.equal(L.rate(), 450);
});

// ---------- 韧性队列：优先级 / 队尾重试 / TTL / 死信 ----------

test('入队即按类型写死 expiresAt，重复 id 被拒', () => {
  const c = clock();
  const q = createResilientPushQueue({ now: c.now });
  const r = q.enqueue({ id: 'a', type: 'marketing' });
  assert.equal(r.ok, true);
  assert.equal(r.expiresAt, 2 * HOUR);
  assert.equal(q.enqueue({ id: 'a', type: 'marketing' }).reason, 'duplicate');
  assert.throws(() => q.enqueue({ id: 'b', type: 'weird' }), /未知消息类型/);
});

test('入队时已过期直接丢弃', () => {
  const q = createResilientPushQueue({ now: () => 0 });
  const r = q.enqueue({ id: 'old', type: 'marketing', expiresAt: -1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'expired');
  assert.equal(q.stats().expired, 1);
});

test('交易类优先于营销类出队', () => {
  const q = createResilientPushQueue({ now: () => 0 });
  q.enqueue({ id: 'm1', type: 'marketing' });
  q.enqueue({ id: 't1', type: 'transactional' });
  q.enqueue({ id: 's1', type: 'security' });
  assert.equal(q.pop().id, 't1'); // priority 0 内按入队序
  assert.equal(q.pop().id, 's1');
  assert.equal(q.pop().id, 'm1');
});

test('失败重试带退避延迟且到期后排到队尾——绝不重排队首', () => {
  const c = clock();
  const q = createResilientPushQueue({ now: c.now, policy: NO_JITTER_POLICY });
  q.enqueue({ id: 'a', type: 'marketing' });
  q.enqueue({ id: 'b', type: 'marketing' });

  const a = q.pop();
  assert.equal(a.id, 'a');
  const nackA = q.nack('a');
  assert.equal(nackA.outcome, 'retry');
  assert.equal(nackA.delayMs, 1_000);
  assert.equal(nackA.visibleAt, 1_000);
  assert.equal(q.delayedSize(), 1);

  assert.equal(q.pop().id, 'b'); // b 先于未到期的 a 发送
  q.ack('b');

  q.enqueue({ id: 'c', type: 'marketing' }); // a 退避窗口内新来的消息
  c.tick(500);
  assert.equal(q.pop(c.now()).id, 'c'); // 未到期的 a 不会插队到 c 前面
  q.ack('c');

  c.tick(500); // 到达 1000ms，a 到期
  const again = q.pop(c.now());
  assert.equal(again.id, 'a'); // a 从延迟堆回到车道尾部
  q.ack('a');
  assert.equal(q.depth(), 0);
  assert.equal(q.stats().retried, 1);
  assert.equal(q.stats().sent, 3);
});

test('超过最大尝试次数进死信队列', () => {
  const c = clock();
  const policy = {
    ...PUSH_POLICY,
    retry: { ...PUSH_POLICY.retry, jitter: 'none', baseMs: 10, maxDelayMs: 1000, maxAttempts: 3 },
  };
  const q = createResilientPushQueue({ now: c.now, policy });
  q.enqueue({ id: 'a', type: 'marketing' });
  const outcomes = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const e = q.pop();
    assert.equal(e.id, 'a');
    const r = q.nack('a');
    outcomes.push(r.outcome);
    if (r.outcome === 'retry') c.tick(r.delayMs);
  }
  assert.deepEqual(outcomes, ['retry', 'retry', 'dlq']);
  assert.equal(q.dlqSize(), 1);
  assert.equal(q.dlqEntries()[0].attempts, 3);
  assert.equal(q.stats().deadLettered, 1);
});

test('过期时间优先于重试：到点的失败消息直接丢弃', () => {
  const c = clock();
  const q = createResilientPushQueue({ now: c.now, policy: NO_JITTER_POLICY });
  q.enqueue({ id: 'a', type: 'security' }); // TTL 30min，expiresAt=1800_000
  const e = q.pop();
  assert.equal(e.id, 'a');
  const r = q.nack('a', { at: 30 * MINUTE });
  assert.equal(r.outcome, 'expired');
  assert.equal(q.stats().expired, 1);
  assert.equal(q.depth(), 0);
});

test('退避后会越过 TTL 的重试不再调度', () => {
  const q = createResilientPushQueue({ now: () => 0, policy: NO_JITTER_POLICY });
  q.enqueue({ id: 'a', type: 'marketing', ttlMs: 500 });
  q.pop();
  const r = q.nack('a'); // 退避 1000ms > 剩余 TTL 500ms
  assert.equal(r.outcome, 'expired');
});

test('pop 到过期消息直接丢弃；sweep 清扫车道与延迟堆', () => {
  const c = clock();
  const q = createResilientPushQueue({ now: c.now, policy: NO_JITTER_POLICY });
  q.enqueue({ id: 'm', type: 'marketing' });
  c.set(2 * HOUR);
  assert.equal(q.pop(c.now()), null);
  assert.equal(q.stats().expired, 1);

  const c2 = clock();
  const q2 = createResilientPushQueue({ now: c2.now, policy: NO_JITTER_POLICY });
  q2.enqueue({ id: 'd', type: 'marketing', ttlMs: 10_000 });
  q2.pop();
  const r = q2.nack('d'); // 退避 1s，visibility=1000 < TTL=10000
  assert.equal(r.outcome, 'retry');
  c2.set(20_000); // 超过 TTL 但延迟消息尚未自然到期
  const removed = q2.sweep(c2.now());
  assert.equal(removed, 1);
  assert.equal(q2.depth(), 0);
});

test('ack 未知 id 返回 false', () => {
  const q = createResilientPushQueue();
  assert.equal(q.ack('nope'), false);
  assert.equal(q.nack('nope').ok, false);
});

// ---------- 端到端小规模闭环 ----------

test('端到端：真实队列 + 分级限流 + 厂商 500/s 窗口，消息全部终态且无过期发送', () => {
  let tMs = 0;
  const now = () => tMs;
  const rng = lcg(20261202);
  const q = createResilientPushQueue({ now, rng });
  const limiter = createTieredRateLimiter({ now });
  const vendor = { sec: -1, used: 0 };
  const sentAt = [];

  for (let i = 0; i < 2000; i += 1) q.enqueue({ id: `m${i}`, type: 'marketing' });
  for (let i = 0; i < 20; i += 1) q.enqueue({ id: `t${i}`, type: 'transactional' });

  let vendorRejects = 0;
  let ticks = 0;
  while (q.depth() > 0 && tMs < 3 * HOUR && ticks < 50_000) {
    ticks += 1;
    const sec = Math.floor(tMs / SECOND);
    if (vendor.sec !== sec) {
      vendor.sec = sec;
      vendor.used = 0;
    }
    let attempts = 0;
    let rl = 0;
    let fail = 0;
    while (limiter.tryTake(1, tMs)) {
      const entry = q.pop(tMs);
      if (!entry) break;
      attempts += 1;
      if (vendor.used >= PUSH_POLICY.vendorHardCapPerSec) {
        vendorRejects += 1;
        rl += 1;
        fail += 1;
        q.nack(entry.id, { at: tMs });
        continue;
      }
      vendor.used += 1;
      if (rng() < 0.01) {
        fail += 1;
        q.nack(entry.id, { at: tMs });
      } else {
        q.ack(entry.id);
        sentAt.push(tMs);
      }
    }
    limiter.report({ total: attempts, rateLimited: rl, failed: fail, at: tMs });
    tMs += SECOND;
  }

  const s = q.stats();
  assert.equal(q.depth(), 0);
  assert.equal(s.enqueued, 2020);
  assert.equal(s.sent + s.expired + s.deadLettered, s.enqueued); // 账实相符
  assert.ok(s.sent >= 2000, `sent=${s.sent}`);
  assert.equal(vendorRejects, 0); // 450/s 闸门始终低于厂商 500 悬崖
  assert.ok(Math.max(...sentAt) < 2 * HOUR); // 营销消息都在有效期内发出
  assert.ok(limiter.state() === 'normal' || limiter.state() === 'degrade');
});
