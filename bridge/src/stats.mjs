
// 统计量：全部走纯函数，同输入必同输出，重放判定才稳定

// 最近秩百分位：排序后取第 ceil(p*n) 个，不做插值、不依赖随机
// 选最近秩而不是插值法，是为了同一串样本重放两次拿到同一个值
export function percentile(samples, p) {
  if (!samples.length) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1];
}

// 均值只用于对照说明，超时阈值禁止用它：右尾分布里均值会被长尾带偏
export function mean(samples) {
  if (!samples.length) return undefined;
  return samples.reduce((a, b) => a + b, 0) / samples.length;
}
