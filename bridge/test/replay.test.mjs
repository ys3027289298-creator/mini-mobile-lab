
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateTrace, splitTrace } from '../src/trace.mjs';
import { buildPolicy, deriveLanePolicies, withLongRunTimeout } from '../src/policy.mjs';
import { replay, compareCleanupStrategies } from '../src/replay.mjs';

function configFrom(trace, segment, durationMs) {
  const samples = segment.completions.map((c) => ({ method: c.method, durationMs: c.durationMs }));
  const common = samples.filter((s) => !trace.profiles[s.method]?.longRun);
  const policy = withLongRunTimeout(buildPolicy(common), 'pickImage', samples);
  const specs = {};
  for (const [m, p] of Object.entries(trace.profiles)) {
    const lane = p.longRun ? 'long' : p.baseMs <= 15 ? 'fast' : 'main';
    (specs[lane] ??= { methods: new Set(), queueBudget: lane === 'fast' ? 32 : lane === 'main' ? 8 : 2, windowMs: lane === 'long' ? 10_000 : 1000 }).methods.add(m);
  }
  const lanes = deriveLanePolicies(samples, segment.calls, { lanes: specs, durationMs });
  const laneCaps = new Map([...lanes].map(([n, l]) => [n, l.cap]));
  const m2l = new Map();
  for (const [n, s] of Object.entries(specs)) for (const m of s.methods) m2l.set(m, n);
  return {
    defaultTimeoutMs: policy.defaultTimeoutMs,
    timeouts: policy.timeouts,
    concurrencyCap: [...laneCaps.values()].reduce((a, b) => a + b, 0),
    laneOf: (m) => m2l.get(m) ?? 'main',
    laneCaps,
    priorities: new Map(Object.entries(trace.profiles).map(([m, p]) => [m, p.priority])),
    agingMs: 500,
  };
}

test('重放确定性：同 trace 同配置跑两次结果完全一致', () => {
  const trace = generateTrace({ seed: 42, durationMs: 60_000 });
  const cfg = configFrom(trace, trace, 60_000);
  const a = replay(trace, cfg);
  const b = replay(trace, cfg);
  assert.deepEqual(a.stats, b.stats);
  assert.deepEqual(a.snapshot, b.snapshot);
  assert.deepEqual(a.outcomes, b.outcomes);
});

test('不同 seed 的 trace 产生不同结果（输入驱动而非写死）', () => {
  const t1 = generateTrace({ seed: 1, durationMs: 30_000 });
  const t2 = generateTrace({ seed: 2, durationMs: 30_000 });
  const r1 = replay(t1, configFrom(t1, t1, 30_000));
  const r2 = replay(t2, configFrom(t2, t2, 30_000));
  assert.notDeepEqual(r1.stats, r2.stats);
});

test('所有提交的调用都有最终结局（resolve 或 timeout），无悬挂', () => {
  const trace = generateTrace({ seed: 42, durationMs: 60_000 });
  const r = replay(trace, configFrom(trace, trace, 60_000));
  const accounted = r.stats.resolved + r.stats.rejected + r.stats.timeouts;
  assert.equal(accounted, r.stats.submitted);
  assert.equal(r.snapshot.inflight, 0);
  assert.equal(r.snapshot.queued, 0);
});

test('真不回调的调用最终判超时；误判数不超过实际晚到数', () => {
  const trace = generateTrace({ seed: 42, durationMs: 120_000 });
  const { test, cut } = splitTrace(trace, 0.6);
  const r = replay(test, configFrom(trace, trace, 120_000));
  const lostCalls = test.calls.length - test.completions.length;
  assert.ok(r.stats.timeouts >= lostCalls);
  assert.ok(r.stats.falseTimeouts <= r.stats.timeouts - lostCalls);
});

test('两策略超时集合完全相同：失效处理只影响内存不影响判定', () => {
  const trace = generateTrace({ seed: 42, durationMs: 60_000 });
  const cmp = compareCleanupStrategies(trace, configFrom(trace, trace, 60_000));
  assert.equal(cmp.sameTimeoutSet, true);
});

test('eager 内存峰值不高于 lazy（lazy 失效表有残留）', () => {
  const trace = generateTrace({ seed: 42, durationMs: 120_000 });
  const cmp = compareCleanupStrategies(trace, configFrom(trace, trace, 120_000));
  const eager = cmp.runs.find((r) => r.strategy === 'eager');
  const lazy = cmp.runs.find((r) => r.strategy === 'lazy');
  assert.ok(eager.memPeak <= lazy.memPeak);
  assert.equal(cmp.winner, 'eager');
});

test('长跑方法不被全局阈值误杀：pickImage 正常完成占多数', () => {
  const trace = generateTrace({ seed: 42, durationMs: 180_000 });
  const r = replay(trace, configFrom(trace, trace, 180_000));
  const pickCalls = trace.calls.filter((c) => c.method === 'pickImage');
  const pickTimedOut = Object.values(r.snapshot.timedOutMethods).filter((m) => m === 'pickImage').length;
  // pickImage 自身 lossRate 3% 左右，误杀（非丢失导致的超时）应很少
  assert.ok(pickTimedOut <= pickCalls.length * 0.15, `timedOut=${pickTimedOut}/${pickCalls.length}`);
});
