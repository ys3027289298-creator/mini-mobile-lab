
// 天气：缓存过期、定位降级、单位转换、预警级别
export function cacheTtl(kind) {
  const table = { now: 10 * 60000, hourly: 60 * 60000, daily: 3 * 3600000, alert: 5 * 60000 };
  return table[kind] ?? table.now;
}

// 定位：精度不够时退回上次已知位置，并标注这不是实时的
export function locate(current, lastKnown, { minAccuracy = 5000 } = {}) {
  if (current && current.accuracy <= minAccuracy) {
    return { source: "gps", lat: current.lat, lng: current.lng };
  }
  if (lastKnown) return { source: "cached", lat: lastKnown.lat, lng: lastKnown.lng, stale: true };
  return { source: "none" };
}

// 单位：内部统一摄氏度，展示时转换
export function convert(celsius, unit) {
  if (unit === "F") return Math.round(celsius * 9 / 5 + 32);
  return Math.round(celsius);
}

// 预警：级别越高越少但越急，低级预警不要频繁推送
export function shouldNotify(level, { minLevel = 3 } = {}) {
  const rank = { blue: 1, yellow: 2, orange: 3, red: 4 };
  return { notify: (rank[level] ?? 0) >= minLevel, level };
}
