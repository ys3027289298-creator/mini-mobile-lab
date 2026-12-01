
// 电量与性能：耗电估算、降级策略、发热判定
export function drainPerHour(components) {
  if (!components || typeof components !== 'object') return -1;
  let sum = 0;
  for (const v of Object.values(components)) {
    if (typeof v !== 'number' || v < 0) return -1;
    sum += v;
  }
  return sum;
}

// 剩余可用时长：容量除以耗电速率
export function hoursLeft(capacityMah, drainMahPerHour) {
  if (capacityMah <= 0 || drainMahPerHour <= 0) return -1;
  return capacityMah / drainMahPerHour;
}

// 降级档位：电量越低越保守
export function level(percent, { saver = 20, critical = 10 } = {}) {
  if (percent < 0 || percent > 100) return null;
  if (percent <= critical) return 'critical';
  if (percent <= saver) return 'saver';
  return 'normal';
}

// 发热：连续高负载时长超阈值就降频
export function thermalState(samples, { hotMs = 30000, hotCpu = 0.7 } = {}) {
  if (!Array.isArray(samples)) return null;
  let run = 0;
  for (const s of samples) {
    if ((s.cpu ?? 0) >= hotCpu) run += s.durMs ?? 0;
    else run = 0;
    if (run >= hotMs) return 'throttled';
  }
  return 'nominal';
}
