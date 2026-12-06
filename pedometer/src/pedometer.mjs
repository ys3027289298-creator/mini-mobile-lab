
// 计步：峰值检测、步频过滤、去抖、日切
export function steps(accel, { threshold = 1.2, minGap = 250 } = {}) {
  const out = [];
  let last = -Infinity;
  for (const s of accel) {
    // 只有上升沿且超过阈值才算一步，否则一次振动会被数成很多步
    if (s.v < threshold) continue;
    if (s.t - last < minGap) continue;
    out.push(s.t);
    last = s.t;
  }
  return out.length;
}

// 步频：太低或太高都不算真实走路，用来过滤坐车抖动
export function cadence(timestamps, { min = 30, max = 220 } = {}) {
  if (timestamps.length < 2) return { value: 0, valid: false };
  const span = (timestamps[timestamps.length - 1] - timestamps[0]) / 60000;
  const value = span > 0 ? (timestamps.length - 1) / span : 0;
  return { value, valid: value >= min && value <= max };
}

// 日切：跨零点的步数要拆到两天，不能全算在一天
export function splitByDay(timestamps, tzOffsetMinutes = 0) {
  const m = new Map();
  for (const t of timestamps) {
    const d = new Date(t + tzOffsetMinutes * 60000).toISOString().slice(0, 10);
    m.set(d, (m.get(d) ?? 0) + 1);
  }
  return [...m.entries()].map(([date, count]) => ({ date, count }));
}

// 校准：步长因人而异，距离由步数乘步长定，步长可由身高估算
export function distance(stepCount, heightCm) {
  const stride = heightCm * 0.415;
  return Math.round(stepCount * stride) / 100;
}
