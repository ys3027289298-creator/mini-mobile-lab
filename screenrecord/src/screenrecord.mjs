
// 录屏：分段、时长上限、降质、隐私遮挡
export function chunk(durationMs, { maxChunkMs = 60000 } = {}) {
  if (!(durationMs > 0)) return [];
  const out = [];
  for (let t = 0; t < durationMs; t += maxChunkMs) {
    out.push({ start: t, end: Math.min(t + maxChunkMs, durationMs) });
  }
  return out;
}

// 上限：超过系统限制要提前停并提示，而不是录到一半被杀
export function checkLimit(elapsed, { maxMs = 600000, warnAt = 0.9 } = {}) {
  const ratio = elapsed / maxMs;
  if (ratio >= 1) return { level: 'stop', ratio };
  if (ratio >= warnAt) return { level: 'warn', ratio, leftMs: maxMs - elapsed };
  return { level: 'ok', ratio };
}

// 降质：分辨率与码率要一起降，只降一个文件反而更大
export function downgrade(profile, { step = 1 } = {}) {
  const levels = [
    { width: 1080, height: 1920, bitrate: 8000000 },
    { width: 720, height: 1280, bitrate: 4000000 },
    { width: 480, height: 854, bitrate: 1500000 },
  ];
  const i = levels.findIndex((l) => l.width === profile.width);
  const next = levels[Math.min(levels.length - 1, Math.max(0, i + step))];
  return { ...next, downgraded: next.width !== profile.width };
}

// 隐私：录制期间弹出的密码框要遮住，不能录进画面
export function shouldMask(area, { sensitive = [] } = {}) {
  return sensitive.some((s) => area.x < s.x + s.width && s.x < area.x + area.width
    && area.y < s.y + s.height && s.y < area.y + area.height);
}
