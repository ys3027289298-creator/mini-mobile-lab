
// 震动：模式、时长、降级
export function pattern(kind) {
  const table = { tap: [10], ok: [20, 60, 20], error: [40, 80, 40, 80, 40], long: [200] };
  return table[kind] ?? [10];
}

// 时长：总时长是各段之和，间隔不计
export function total(seq) {
  return seq.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0);
}

// 降级：设备不支持震动时不能报错，返回空模式
export function fallback(supported) {
  return supported ? null : { supported: false, pattern: [] };
}

// 频率：短震动不能超过每秒若干次，超了就合并
export function throttle(events, windowMs = 1000, max = 5) {
  const out = [];
  for (const e of events) {
    const recent = out.filter((x) => e - x < windowMs);
    if (recent.length < max) out.push(e);
  }
  return out;
}
