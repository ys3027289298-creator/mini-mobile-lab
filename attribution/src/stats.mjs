// 统计小工具：分位数（时间阈值取 P90）、均值、偏差。
// 零依赖、纯函数；分位数方法显式固定为 Type-7 线性插值（与 numpy 默认一致），
// 这样「九十分位阈值」在任何机器上复算都是同一个数。

export function sortedFinite(xs) {
  return xs
    .map(Number)
    .filter((x) => Number.isFinite(x))
    .sort((a, b) => a - b);
}

// Type-7 分位数：n 个样本排序后，位置 h = (n - 1) * p，
// 在下标 floor(h) 与 ceil(h) 之间线性插值。
export function percentile(xs, p) {
  const s = sortedFinite(xs);
  if (s.length === 0) return undefined;
  if (p <= 0) return s[0];
  if (p >= 1) return s[s.length - 1];
  const h = (s.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  if (lo === hi) return s[lo];
  const frac = h - lo;
  return s[lo] + (s[hi] - s[lo]) * frac;
}

export const median = (xs) => percentile(xs, 0.5);

export function mean(xs) {
  const s = sortedFinite(xs);
  if (s.length === 0) return undefined;
  return s.reduce((a, b) => a + b, 0) / s.length;
}

// 最近秩分位数（取下标 ceil(p*n)-1），作为口径对照写进报告。
export function nearestRankPercentile(xs, p) {
  const s = sortedFinite(xs);
  if (s.length === 0) return undefined;
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1));
  return s[idx];
}

// 一组数值相对中心值的最大相对偏差（中心为 0 时退化为绝对偏差）。
// 用来落实「三个结论误差不超过两成」：多种子结果相对主种子的漂移 ≤ 0.2。
export function maxRelativeDeviation(values, center) {
  const vs = values.filter((v) => Number.isFinite(v));
  if (vs.length === 0) return undefined;
  const c = Number.isFinite(center) && center !== 0 ? center : mean(vs);
  if (!c) return Math.max(...vs.map((v) => Math.abs(v)));
  return Math.max(...vs.map((v) => Math.abs(v - c) / Math.abs(c)));
}

// 把毫秒时长格式化成「x.xx 分钟」，仅用于报告展示。
export function msToMinutes(ms) {
  return ms / 60000;
}
