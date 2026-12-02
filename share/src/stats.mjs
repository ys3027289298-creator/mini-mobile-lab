
// 统计量：纯函数，同输入必同输出；渠道列表、超时阈值都不依赖随机或墙钟。
// 超时阈值取分位数而不是均值：回传耗时是右尾分布，均值会被偶尔的长尾拖高，
// 把大多数本该在几百毫秒内结束的分享也拖成「分享中」。

// 最近秩百分位：排序后取第 ceil(p*n) 个，不插值。
// 选最近秩是为了同一段历史重放两次得到同一个阈值。
export function percentile(samples, p) {
  if (!Array.isArray(samples) || !samples.length) return undefined;
  const q = Number(p);
  if (!(q > 0) || q > 1) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1];
}

// 均值只用于对照说明，不参与超时整定。
export function mean(samples) {
  if (!Array.isArray(samples) || !samples.length) return undefined;
  return samples.reduce((a, b) => a + b, 0) / samples.length;
}
