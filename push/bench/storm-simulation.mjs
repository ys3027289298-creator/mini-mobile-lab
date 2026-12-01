// 大促风暴仿真：用真实的 resilience 策略函数在 500 万条规模下验证修复效果。
// 运行：node push/bench/storm-simulation.mjs
// 不参与 node --test（文件名不含 .test.）；结果写入同目录 storm-results.json。
//
// 模型口径（每秒一个离散步长，会计级队列计数，策略原语全部来自 ../src/resilience.mjs）：
//   - 厂商通道：固定 1s 窗口硬容量 500/s，超出部分返回限流（事故给定悬崖）；
//   - 修复方案：真实 createTieredRateLimiter 给令牌、真实 backoffDelayMs 算退避、
//     TTL=营销半衰期 2h，失败消息进延迟池、到期回 ready 队尾；
//   - 旧方案：自限 1000/s，失败零延迟重排队首、无 TTL（正反馈的理想化会计模型，
//     厂商按容量全量接收，未建模限流处罚/连接停顿——那部分正是事故中拖到次日早晨的原因）。

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  PUSH_POLICY,
  CTR_HALF_LIFE_MS,
  backoffDelayMs,
  createTieredRateLimiter,
  HOUR,
} from '../src/resilience.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 修复方案：500 万营销消息 t=0 一次性入队，TTL=2h
function runFixedStorm({
  n = 5_000_000,
  horizonSec = 4 * HOUR / 1000,
  seed = 20261202,
  transientP = 0.005,
  vendorCapAt = () => PUSH_POLICY.vendorHardCapPerSec,
  label = 'fixed',
} = {}) {
  const rng = mulberry32(seed);
  const ttlSec = CTR_HALF_LIFE_MS.marketing / 1000;
  const maxAttempts = PUSH_POLICY.retry.maxAttempts;
  const limiter = createTieredRateLimiter({ policy: PUSH_POLICY, now: () => 0 });

  // ready 池：{ gen: 已完成尝试次数, count }，池序即 FIFO/队尾顺序
  let ready = [{ gen: 0, count: n }];
  // 延迟重试池：{ dueSec, gen, count }
  let delayed = [];

  let delivered = 0;
  let expired = 0;
  let deadLettered = 0;
  let attemptsTotal = 0;
  let vendorRejects = 0;
  let transientFailures = 0;
  let retriesScheduled = 0;
  let maxRetryWaitSec = 0;
  let peakUndelivered = n;
  let finishSec = null;
  const tierTransitions = [];

  const readyCount = () => ready.reduce((s, p) => s + p.count, 0);
  const delayedCount = () => delayed.reduce((s, d) => s + d.count, 0);

  const scheduleFailure = (gen, t) => {
    const made = gen + 1; // 本次失败是第几次投递
    if (made >= maxAttempts) {
      deadLettered += 1;
      return;
    }
    const delayMs = backoffDelayMs(gen, {
      baseMs: PUSH_POLICY.retry.baseMs,
      maxDelayMs: PUSH_POLICY.retry.maxDelayMs,
      jitter: PUSH_POLICY.retry.jitter,
      rng,
    });
    const waitSec = Math.max(1, Math.ceil(delayMs / 1000));
    maxRetryWaitSec = Math.max(maxRetryWaitSec, waitSec);
    const dueSec = t + waitSec;
    const g = made;
    const bucket = delayed.find((d) => d.dueSec === dueSec && d.gen === g);
    if (bucket) bucket.count += 1;
    else delayed.push({ dueSec, gen: g, count: 1 });
    retriesScheduled += 1;
  };

  for (let t = 0; t < horizonSec; t += 1) {
    // 1) 到期重试回到 ready 队尾（新池追加在尾部）
    const due = delayed.filter((d) => d.dueSec <= t);
    if (due.length > 0) {
      delayed = delayed.filter((d) => d.dueSec > t);
      for (const d of due) ready.push({ gen: d.gen, count: d.count });
    }

    // 2) TTL 到期清理：所有营销消息 expiresAt = 入队时刻 + 2h
    if (t >= ttlSec) {
      expired += readyCount() + delayedCount();
      ready = [];
      delayed = [];
      finishSec = t;
      break;
    }

    // 3) 发送：限流器令牌闸门 + 厂商秒窗口
    let secAttempts = 0;
    let secRl = 0;
    let secFail = 0;
    let vendorUsed = 0;
    const cap = vendorCapAt(t);

    while (ready.length > 0 && limiter.tryTake(1, t * 1000)) {
      const pool = ready[0];
      pool.count -= 1;
      if (pool.count === 0) ready.shift();
      secAttempts += 1;
      attemptsTotal += 1;

      if (vendorUsed >= cap) {
        vendorRejects += 1;
        secRl += 1;
        secFail += 1;
        scheduleFailure(pool.gen, t);
        continue;
      }
      vendorUsed += 1;

      if (rng() < transientP) {
        transientFailures += 1;
        secFail += 1;
        scheduleFailure(pool.gen, t);
      } else {
        delivered += 1;
      }
    }

    // 4) 结果回灌分级控制器
    const before = limiter.state();
    limiter.report({ total: secAttempts, rateLimited: secRl, failed: secFail, at: t * 1000 });
    if (limiter.state() !== before) {
      tierTransitions.push({ sec: t, from: before, to: limiter.state(), ratePerSec: limiter.rate() });
    }

    const undelivered = readyCount() + delayedCount();
    if (undelivered > peakUndelivered) peakUndelivered = undelivered;
    if (undelivered === 0 && finishSec === null) {
      finishSec = t + 1;
      break;
    }
  }

  const accounted = delivered + expired + deadLettered;
  return {
    scenario: label,
    n,
    seed,
    transientP,
    ttlSec,
    finishSec,
    finishHours: finishSec === null ? null : Number((finishSec / 3600).toFixed(2)),
    delivered,
    expiredDropped: expired,
    deadLettered,
    conservationOk: accounted === n,
    attemptsTotal,
    retryAttempts: retriesScheduled,
    vendorRejects,
    transientFailures,
    maxRetryWaitSec,
    peakUndelivered,
    usefulReachRatio: Number((delivered / n).toFixed(4)),
    finalTier: limiter.state(),
    tierTransitions,
  };
}

// 旧方案对照：1000/s 自限 + 失败立即重排队首 + 无 TTL
function runLegacyStorm({ n = 5_000_000, horizonSec = 14 * HOUR / 1000, configRate = 1000, vendorCap = 500 } = {}) {
  let depth = n; // 未投递（含被拒后仍在队首的消息）
  let delivered = 0;
  let vendorRejects = 0;
  let attemptsTotal = 0;
  let finishSec = null;
  const samples = [];

  for (let t = 0; t < horizonSec; t += 1) {
    if (depth === 0) {
      finishSec = t;
      break;
    }
    const offered = Math.min(configRate, depth);
    const accepted = Math.min(offered, vendorCap);
    const rejected = offered - accepted;
    delivered += accepted;
    vendorRejects += rejected;
    attemptsTotal += offered;
    depth -= accepted; // 被拒消息不离开队列（且被重排到队首）
    if (t < 3 || t % 3600 === 0) {
      samples.push({ sec: t, offered, accepted, rejected, depth });
    }
    if (depth === 0) {
      finishSec = t + 1;
      break;
    }
  }

  return {
    scenario: 'legacy_head_requeue_no_ttl',
    n,
    configRate,
    vendorCap,
    finishSec,
    finishHours: finishSec === null ? null : Number((finishSec / 3600).toFixed(2)),
    delivered,
    vendorRejects,
    attemptsTotal,
    retryAmplification: Number((attemptsTotal / n).toFixed(3)),
    samples,
    modelNote:
      '理想化会计模型：厂商每个秒窗口按 500/s 全量接收，未建模 429 处罚冷却、连接停顿与多 worker 抖动；' +
      '这些正反馈放大因素正是真实事故中 20:00 到次日早晨才消化的原因。',
  };
}

const fixed = runFixedStorm();
const degraded = runFixedStorm({
  label: 'fixed_with_vendor_degradation(500->120 for 10min)',
  transientP: 0,
  seed: 7,
  vendorCapAt: (t) => (t >= 600 && t < 1200 ? 120 : PUSH_POLICY.vendorHardCapPerSec),
});
const legacy = runLegacyStorm();

const capacityMath = {
  vendorHardCapPerSec: 500,
  safeRatePerSec: PUSH_POLICY.rateTiers.normal,
  ttlMarketingSec: CTR_HALF_LIFE_MS.marketing / 1000,
  maxUsefulAtHardCap: 500 * (CTR_HALF_LIFE_MS.marketing / 1000),
  maxUsefulAtSafeRate: PUSH_POLICY.rateTiers.normal * (CTR_HALF_LIFE_MS.marketing / 1000),
  channelsNeededFor5MAtSafeRate: Math.ceil(5_000_000 / (PUSH_POLICY.rateTiers.normal * (CTR_HALF_LIFE_MS.marketing / 1000))),
  oldConfigNaiveMinutes: Math.round((5_000_000 / 1000) / 60),
  vendorBoundMinutes: Math.round((5_000_000 / 500) / 60),
};

const result = {
  generatedAt: new Date().toISOString(),
  policy: PUSH_POLICY,
  ttlByType: CTR_HALF_LIFE_MS,
  capacityMath,
  scenarios: { fixed, degraded, legacy },
};

writeFileSync(join(here, 'storm-results.json'), `${JSON.stringify(result, null, 2)}\n`);

const fmt = (x) => x.toLocaleString('en-US');
console.log('=== 容量约束 ===');
console.log(`营销 TTL=${capacityMath.ttlMarketingSec / 3600}h；单通道 2h 内最多有效发送 `
  + `硬顶 ${fmt(capacityMath.maxUsefulAtHardCap)} 条 / 安全速率 ${fmt(capacityMath.maxUsefulAtSafeRate)} 条`);
console.log(`500 万条在安全速率下需要 ${capacityMath.channelsNeededFor5MAtSafeRate} 条厂商通道（或上游摊峰/按价值子集发送）`);
console.log(`旧配置 1000/s 朴素估算 ${capacityMath.oldConfigNaiveMinutes} 分钟；受厂商 500 悬崖约束下界 ${capacityMath.vendorBoundMinutes} 分钟`);

console.log('\n=== 修复方案（500 万营销，真实策略原语）===');
console.log(`结束时刻 ${fixed.finishHours}h（TTL 清扫）；送达 ${fmt(fixed.delivered)}（${(fixed.usefulReachRatio * 100).toFixed(1)}%）`
  + `；过期丢弃 ${fmt(fixed.expiredDropped)}；死信 ${fmt(fixed.deadLettered)}；账实相符=${fixed.conservationOk}`);
console.log(`总尝试 ${fmt(fixed.attemptsTotal)}；退避重试调度 ${fmt(fixed.retryAttempts)}；厂商限流拒绝 ${fixed.vendorRejects}；`
  + `瞬时失败 ${fmt(fixed.transientFailures)}；观测最大重试等待 ${fixed.maxRetryWaitSec}s；档位切换 ${fixed.tierTransitions.length} 次`);

console.log('\n=== 厂商通道降级演练（600–1200s 容量 500→120）===');
console.log(`结束 ${degraded.finishHours}h；送达 ${fmt(degraded.delivered)}；过期 ${fmt(degraded.expiredDropped)}；`
  + `厂商拒绝 ${fmt(degraded.vendorRejects)}；档位轨迹：`);
for (const tr of degraded.tierTransitions) console.log(`  t=${tr.sec}s ${tr.from} → ${tr.to} @ ${tr.ratePerSec}/s`);
console.log(`  最终档位 ${degraded.finalTier}`);

console.log('\n=== 旧方案对照（队首重排、无退避、无 TTL 的理想模型）===');
console.log(`理想排空 ${legacy.finishHours}h；送达 ${fmt(legacy.delivered)}；厂商限流拒绝 ${fmt(legacy.vendorRejects)}；`
  + `总尝试 ${fmt(legacy.attemptsTotal)}（重试放大 ${legacy.retryAmplification}×）`);
console.log(`\n结果已写入 push/bench/storm-results.json`);
