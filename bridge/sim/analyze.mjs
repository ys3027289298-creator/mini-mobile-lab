// 端到端分析：trace 生成 → 校准段整定 → 测试段重放 → 两策略对比 → ±20% 校验
// 运行：node bridge/sim/analyze.mjs
import { generateTrace, splitTrace } from '../src/trace.mjs';
import {
  buildPolicy,
  deriveLanePolicies,
  withLongRunTimeout,
} from '../src/policy.mjs';
import { percentile, mean } from '../src/stats.mjs';
import { replay, compareCleanupStrategies } from '../src/replay.mjs';

const QUANTILE = 0.99;
const TOLERANCE = 0.2;

// 车道划分与重放器保持一致：baseMs<=15 的走快车道，长跑方法独立车道
function laneSpecs(profiles, { timeoutMs } = {}) {
  const fast = new Set();
  const main = new Set();
  const long = new Set();
  for (const [m, p] of Object.entries(profiles)) {
    if (p.longRun) long.add(m);
    else if (p.baseMs <= 15) fast.add(m);
    else main.add(m);
  }
  return {
    fast: { methods: fast, queueBudget: 32, timeoutMs, windowMs: 1000 },
    main: { methods: main, queueBudget: 8, timeoutMs, windowMs: 1000 },
    long: { methods: long, queueBudget: 2, windowMs: 10_000 },
  };
}

function samplesOf(trace) {
  return trace.completions.map((c) => ({ method: c.method, durationMs: c.durationMs }));
}

function commonSamples(samples, profiles) {
  return samples.filter((s) => !profiles[s.method]?.longRun);
}

function within20pct(calib, full) {
  return Math.abs(calib - full) / full <= TOLERANCE;
}

function run() {
  const trace = generateTrace({ seed: 42, durationMs: 180_000 });
  const { train, test, cut } = splitTrace(trace, 0.6);

  // ---- 超时整定：每方法 p99，长跑方法单列 ----
  const trainSamples = samplesOf(train);
  const trainCommon = commonSamples(trainSamples, trace.profiles);
  const policy = buildPolicy(trainCommon, { quantile: QUANTILE });
  const longRunPolicy = withLongRunTimeout(policy, 'pickImage', trainSamples, { quantile: QUANTILE });

  // ---- 并发整定：分车道，峰值到达率 × p90 服务时间 ----
  const lanes = deriveLanePolicies(
    trainSamples,
    train.calls,
    { lanes: laneSpecs(trace.profiles, { timeoutMs: longRunPolicy.defaultTimeoutMs }), durationMs: cut },
  );
  // 桥的主闸门不能小于快车道容量，否则快车道方法会在 JS 队列里被慢调用堵死
  const concurrencyCap = lanes.get('fast').cap;

  // ---- 全量参考值：用于 ±20% 校验 ----
  const fullSamples = samplesOf(trace);
  const fullCommon = commonSamples(fullSamples, trace.profiles);
  const refPolicy = buildPolicy(fullCommon, { quantile: QUANTILE });
  const refLong = withLongRunTimeout(refPolicy, 'pickImage', fullSamples, { quantile: QUANTILE });
  const refLanes = deriveLanePolicies(
    fullSamples,
    trace.calls,
    { lanes: laneSpecs(trace.profiles, { timeoutMs: refLong.defaultTimeoutMs }), durationMs: trace.durationMs },
  );

  const priorities = new Map(
    Object.entries(trace.profiles).map(([m, p]) => [m, p.priority]),
  );
  const specs = laneSpecs(trace.profiles, { timeoutMs: longRunPolicy.defaultTimeoutMs });
  const methodToLane = new Map();
  for (const [name, spec] of Object.entries(specs)) {
    for (const m of spec.methods) methodToLane.set(m, name);
  }
  const laneCaps = new Map([...lanes].map(([name, l]) => [name, l.cap]));
  // 全局闸门 = 各车道配额之和；真正的隔离由车道配额保证
  const globalCap = [...laneCaps.values()].reduce((a, b) => a + b, 0);
  const bridgeConfig = {
    defaultTimeoutMs: longRunPolicy.defaultTimeoutMs,
    timeouts: longRunPolicy.timeouts,
    concurrencyCap: globalCap,
    laneOf: (method) => methodToLane.get(method) ?? 'main',
    laneCaps,
    priorities,
    agingMs: 500,
    deadTtlFactor: 2,
  };

  // ---- 测试段重放 ----
  const result = replay(test, bridgeConfig);
  const comparison = compareCleanupStrategies(test, bridgeConfig);

  // ---- 指标 ----
  const testCalls = test.calls.length;
  const trueLoss = testCalls - test.completions.length; // 真不回调
  // 两个口径：
  // - amongTimeouts：误判占超时的比例（超时里有多少其实原生返回了）
  // - amongCalls：误判占总调用的比例，对应题目「误判比例 ≈ 1-分位」的口径
  const falseRateAmongTimeouts = result.stats.falseTimeouts / Math.max(1, result.stats.timeouts);
  const falseRateAmongCalls = result.stats.falseTimeouts / testCalls;
  const p99MisjudgeTheory = 1 - QUANTILE; // 题目给的近似关系：误判比例 ≈ 1 - 所取分位

  // ---- ±20% 校验 ----
  const checks = [];
  for (const [method, fullMs] of refLong.timeouts) {
    const calibMs = longRunPolicy.timeouts.get(method);
    checks.push({ metric: `timeout:${method}`, calib: calibMs, reference: fullMs, pass: within20pct(calibMs, fullMs) });
  }
  const refGlobalCap = [...refLanes.values()].reduce((a, l) => a + l.cap, 0);
  checks.push({ metric: 'concurrencyCap', calib: globalCap, reference: refGlobalCap, pass: within20pct(globalCap, refGlobalCap) });
  for (const [name, lane] of lanes) {
    const ref = refLanes.get(name);
    checks.push({
      metric: `laneCap:${name}`,
      calib: lane.cap,
      reference: ref.cap,
      pass: within20pct(lane.cap, ref.cap),
    });
  }

  // ---- 重放稳定性：同配置再跑一遍，逐项对比 ----
  const replay2 = replay(test, bridgeConfig);
  const stable = JSON.stringify({ s: result.stats, p: result.snapshot })
    === JSON.stringify({ s: replay2.stats, p: replay2.snapshot });

  return {
    cut,
    calibration: {
      quantile: QUANTILE,
      defaultTimeoutMs: longRunPolicy.defaultTimeoutMs,
      methodTimeouts: Object.fromEntries(longRunPolicy.timeouts),
      diagnostics: Object.fromEntries(longRunPolicy.diagnostics),
      lanes: Object.fromEntries(lanes),
      concurrencyCap: globalCap,
    },
    reference: {
      defaultTimeoutMs: refLong.defaultTimeoutMs,
      methodTimeouts: Object.fromEntries(refLong.timeouts),
      lanes: Object.fromEntries(refLanes),
      concurrencyCap: [...refLanes.values()].reduce((a, l) => a + l.cap, 0),
      globalMeanMs: Math.round(mean(fullCommon.map((s) => s.durationMs))),
      globalP99Ms: percentile(fullCommon.map((s) => s.durationMs), QUANTILE),
    },
    replay: {
      calls: testCalls,
      completed: test.completions.length,
      trueLoss,
      stats: result.stats,
      memPeak: result.memPeak,
      falseTimeoutRateAmongTimeouts: Math.round(falseRateAmongTimeouts * 1000) / 1000,
      falseTimeoutRateAmongCalls: Math.round(falseRateAmongCalls * 10000) / 10000,
      theoreticalMisjudgeAmongCalls: p99MisjudgeTheory,
    },
    strategyComparison: {
      winner: comparison.winner,
      sameTimeoutSet: comparison.sameTimeoutSet,
      runs: comparison.runs,
    },
    checks,
    replayStable: stable,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(run(), null, 2));
}
