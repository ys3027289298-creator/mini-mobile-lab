
// 传感器：采样率、低通滤波、步数与朝向、异常值剔除
// 采样率：按频率设间隔，太高耗电、太低漏事件
export function sampleInterval(hz) {
  if (!(hz > 0)) return -1;
  return Math.round(1000 / hz);
}

// 一阶低通：alpha 由截止频率与采样间隔定出
export function lowpass(prev, cur, alpha) {
  const a = Math.min(1, Math.max(0, alpha));
  return a * cur + (1 - a) * prev;
}

export function alphaFor(cutoffHz, dtSec) {
  if (cutoffHz <= 0 || dtSec <= 0) return -1;
  const rc = 1 / (2 * Math.PI * cutoffHz);
  return dtSec / (rc + dtSec);
}

// 步数：把加速度模长过阈值再过零检测，避免重复计数
export function countSteps(samples, { threshold = 1.2, minGap = 3 } = {}) {
  let n = 0, last = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] > threshold && i - last >= minGap) { n++; last = i; }
  }
  return n;
}

// 异常值：超出量程的样本丢掉，但不能丢太多，超过比例要报警
export function filterOutliers(samples, { max = 20 } = {}) {
  const kept = samples.filter((s) => Math.abs(s) <= max);
  const dropped = samples.length - kept.length;
  return { kept, dropped, ratio: samples.length ? dropped / samples.length : 0, alert: samples.length > 0 && dropped / samples.length > 0.1 };
}
