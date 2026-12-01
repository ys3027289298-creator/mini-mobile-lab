
// 策略整定：超时阈值与并发上限都从耗时分布里推出，不允许拍脑袋
import { percentile, mean } from './stats.mjs';

// 每个观测样本：{ method, durationMs }（只统计真正回调了的调用，不回调的没有耗时）
// 返回每个方法的 p99 阈值与全局默认阈值
export function buildPolicy(samples, { quantile = 0.99, minMs = 1 } = {}) {
  const byMethod = new Map();
  const all = [];
  for (const s of samples) {
    if (!byMethod.has(s.method)) byMethod.set(s.method, []);
    byMethod.get(s.method).push(s.durationMs);
    all.push(s.durationMs);
  }

  const timeouts = new Map();
  const diagnostics = new Map();
  for (const [method, arr] of byMethod) {
    const p99 = percentile(arr, quantile);
    // 均值仅记录用于对照，明确不参与阈值
    diagnostics.set(method, {
      count: arr.length,
      p99,
      mean: Math.round(mean(arr) * 100) / 100,
    });
    timeouts.set(method, Math.max(minMs, Math.ceil(p99)));
  }
  const defaultTimeoutMs = Math.max(minMs, Math.ceil(percentile(all, quantile)));
  return { quantile, defaultTimeoutMs, timeouts, diagnostics };
}

// 并发上限由「原生侧单次处理耗时 × 队列长度预算」定出，并受两条硬约束：
// 1) 稳定态约束：单线程处理机的吞吐 = cap / serviceMs，必须 >= 到达率，
//    否则队列只增不减，排队本身就会把调用拖到超时（Little 定律：cap >= λ*s）。
//    到达率取滑动窗峰值、服务时间取 p90：均值只能保证平均不积压，突发一样误杀
// 2) 队列预算约束：允许排在自己前面的调用数为 L 时，cap <= L + 1
// 取两者的较小可行值；预算给不出可行值时按稳定态下限放行并标记 saturated
export function deriveConcurrency(serviceSamples, {
  serviceQuantile = 0.9, // 排队要扛偏慢调用，取 p90 而非 p50
  queueBudget = 4,
  arrivalQps = 0,
  timeoutMs,
  minCap = 1,
} = {}) {
  const serviceMs = percentile(serviceSamples, serviceQuantile);
  const stabilityCap = Math.max(minCap, Math.ceil(arrivalQps * serviceMs / 1000));
  const budgetCap = queueBudget + 1;
  const cap = Math.max(minCap, Math.min(stabilityCap, budgetCap));
  const saturated = stabilityCap > budgetCap;
  // 超时复核：满载时队首等待 (cap-1)*serviceMs，应小于默认超时
  const queueWaitMs = (cap - 1) * serviceMs;
  return {
    cap,
    serviceMs,
    serviceQuantile,
    stabilityCap,
    budgetCap,
    saturated,
    queueWaitMs,
    timeoutSafe: timeoutMs === undefined || queueWaitMs < timeoutMs,
  };
}

// 分车道整定：快/慢方法在原生侧走不同处理机，服务时间分布差一个数量级，
// 用混合 p90 估服务时间会把快车道的并发上限压到严重欠配
// lanes: { laneName: { methods: Set<string>, queueBudget, windowMs } }
export function deriveLanePolicies(samples, callEvents, {
  lanes,
  durationMs,
  serviceQuantile = 0.9,
} = {}) {
  const result = new Map();
  for (const [laneName, spec] of Object.entries(lanes)) {
    const laneSamples = samples.filter((s) => spec.methods.has(s.method)).map((s) => s.durationMs);
    const laneCalls = callEvents.filter((c) => spec.methods.has(c.method)).map((c) => c.at);
    if (!laneSamples.length) {
      result.set(laneName, { cap: 1, serviceMs: 0, peakQps: 0 });
      continue;
    }
    const { peakQps } = peakArrivalQps(laneCalls, { windowMs: spec.windowMs ?? 1000, durationMs });
    const derived = deriveConcurrency(laneSamples, {
      serviceQuantile,
      queueBudget: spec.queueBudget,
      arrivalQps: peakQps,
      timeoutMs: spec.timeoutMs,
    });
    result.set(laneName, { ...derived, peakQps, avgQps: laneCalls.length / (durationMs / 1000) });
  }
  return result;
}

// 滑动窗峰值到达率：把调用按 windowMs 分桶，取最忙一窗的 qps
// 并发闸门要扛的是峰值而不是均值，否则突发段排队必触发超时
export function peakArrivalQps(callTimes, { windowMs = 1000, durationMs } = {}) {
  if (!callTimes.length) return 0;
  const buckets = new Map();
  for (const at of callTimes) {
    const b = Math.floor(at / windowMs);
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  const spanWindows = Math.max(1, (durationMs ?? Math.max(...callTimes)) / windowMs);
  const peak = Math.max(...buckets.values());
  return { peakQps: peak * (1000 / windowMs), avgQps: callTimes.length / spanWindows };
}

// 长耗时方法（如选图）单独给阈值：不能套全局 p99，否则必然误杀
export function withLongRunTimeout(policy, method, samples, { quantile = 0.99 } = {}) {
  const arr = samples.filter((s) => s.method === method).map((s) => s.durationMs);
  if (!arr.length) return policy;
  const next = new Map(policy.timeouts);
  next.set(method, Math.ceil(percentile(arr, quantile)));
  return { ...policy, timeouts: next };
}
