
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPolicy, deriveConcurrency, withLongRunTimeout, peakArrivalQps, deriveLanePolicies } from '../src/policy.mjs';

function samples(n, fn) {
  return Array.from({ length: n }, (_, i) => ({ method: 'm', durationMs: fn(i) }));
}

test('超时阈值取 p99 而非均值：长尾样本下 p99 明显更大', () => {
  // 1000 个样本：前 989 个为 10，后 11 个为 500；
  // 最近秩 p99 = 第 ceil(0.99*1000)=990 位，落在 500 这一段
  const s = samples(1000, (i) => (i < 989 ? 10 : 500));
  const policy = buildPolicy(s, { quantile: 0.99 });
  assert.equal(policy.timeouts.get('m'), 500);
  assert.ok(policy.diagnostics.get('m').mean < 60);
});

test('每方法独立阈值', () => {
  const s = [
    ...samples(50, () => 10).map((x) => ({ ...x, method: 'fast' })),
    ...samples(50, () => 300).map((x) => ({ ...x, method: 'slow' })),
  ];
  const policy = buildPolicy(s, { quantile: 0.99 });
  assert.ok(policy.timeouts.get('slow') > policy.timeouts.get('fast') * 10);
});

test('长跑方法单独阈值：不被全局默认值误杀', () => {
  const s = [
    ...samples(100, () => 20).map((x) => ({ ...x, method: 'fast' })),
    ...samples(20, () => 3000).map((x) => ({ ...x, method: 'pickImage' })),
  ];
  const base = buildPolicy(s, { quantile: 0.99 });
  const withLong = withLongRunTimeout(base, 'pickImage', s, { quantile: 0.99 });
  assert.ok(withLong.timeouts.get('pickImage') >= 3000);
  assert.ok(withLong.timeouts.get('fast') < 100);
});

test('并发上限：稳定态公式 cap = ceil(峰值qps * p90服务ms / 1000)', () => {
  // 100 个样本里 89 个 10、11 个 20，最近秩 p90=第90位=20；
  // 100 qps * 20ms / 1000 = 2 -> cap=2
  const serviceSamples = Array.from({ length: 100 }, (_, i) => (i < 89 ? 10 : 20));
  const r = deriveConcurrency(serviceSamples, { arrivalQps: 100, queueBudget: 10 });
  assert.equal(r.cap, 2);
  assert.equal(r.serviceMs, 20);
  assert.equal(r.saturated, false);
});

test('队列预算是硬上限：预算不足时 saturated 并截断', () => {
  const r = deriveConcurrency([20], { arrivalQps: 1000, queueBudget: 2 });
  assert.equal(r.cap, 3); // budgetCap = 2+1
  assert.equal(r.saturated, true);
});

test('峰值到达率：突发窗的 qps 高于均值', () => {
  const times = [10, 20, 30, 40, 50, 5000, 5010]; // 前 5 个挤在 100ms 窗
  const r = peakArrivalQps(times, { windowMs: 1000, durationMs: 6000 });
  assert.ok(r.peakQps > r.avgQps);
  assert.equal(r.peakQps, 5);
});

test('分车道整定：快慢车道服务时间不同，cap 各自推导', () => {
  const samples = [
    ...Array.from({ length: 100 }, () => ({ method: 'fast', durationMs: 10 })),
    ...Array.from({ length: 100 }, () => ({ method: 'slow', durationMs: 200 })),
  ];
  const calls = [
    ...Array.from({ length: 100 }, (_, i) => ({ at: i * 10, method: 'fast' })),
    ...Array.from({ length: 100 }, (_, i) => ({ at: i * 10, method: 'slow' })),
  ];
  const lanes = deriveLanePolicies(samples, calls, {
    lanes: {
      fast: { methods: new Set(['fast']), queueBudget: 10 },
      slow: { methods: new Set(['slow']), queueBudget: 10 },
    },
    durationMs: 1000,
  });
  assert.ok(lanes.get('slow').serviceMs > lanes.get('fast').serviceMs);
  assert.ok(lanes.get('slow').cap >= lanes.get('fast').cap);
});
