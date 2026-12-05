
// 指南针：方位归一、平滑、偏角校正、精度判定
export function normalize(deg) {
  const d = Number(deg) % 360;
  return d < 0 ? d + 360 : d;
}

// 方位名：八个方向，边界要对齐（22.5 度分界）
export function bearing(deg) {
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const d = normalize(deg);
  return names[Math.round(d / 45) % 8];
}

// 平滑：磁力计抖动大，要用低通滤波，但不能太慢否则转向滞后
export function smooth(prev, next, { alpha = 0.2 } = {}) {
  // 跨 0 度要走近路，直接插值会在 359 和 1 之间绕一圈
  let diff = normalize(next) - normalize(prev);
  if (diff > 180) diff -= 360;
  if (diff < -180) diff += 360;
  return normalize(prev + diff * alpha);
}

// 偏角：真北与磁北差一个偏角，由「所在位置」定出
export function declination(magnetic, declinationDeg) {
  return normalize(magnetic + declinationDeg);
}

// 精度：没有磁力计或受干扰时要提示，不能给一个假的方向
export function accuracy(level) {
  if (level >= 3) return { ok: true };
  if (level === 2) return { ok: true, warn: 'weak' };
  return { ok: false, reason: level <= 0 ? 'unavailable' : 'unreliable' };
}
