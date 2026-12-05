
// 投屏：设备发现、连接状态、画质自适应、断连重连
export function mergeScan(prev, found) {
  const m = new Map(prev.map((d) => [d.id, d]));
  for (const d of found) {
    const old = m.get(d.id);
    m.set(d.id, old ? { ...old, ...d, seen: (old.seen ?? 1) + 1 } : { ...d, seen: 1 });
  }
  return [...m.values()];
}

const NEXT = { idle: ['searching'], searching: ['connecting', 'idle'], connecting: ['connected', 'idle'], connected: ['idle'] };
export function transition(from, to) {
  return (NEXT[from] ?? []).includes(to) ? { ok: true } : { ok: false, from, to };
}

// 画质：投屏的带宽有限，分辨率要随实测吞吐调整
export function pickProfile(throughputMbps, profiles = [
  { name: '4k', need: 25 },
  { name: '1080p', need: 8 },
  { name: '720p', need: 4 },
  { name: '480p', need: 1.5 },
]) {
  const sorted = [...profiles].sort((a, b) => b.need - a.need);
  const hit = sorted.find((p) => throughputMbps >= p.need);
  return hit ?? { name: 'lowest', need: 0 };
}

// 重连：断开之后要自动重试，但次数有上限且要退避
export function retryPlan(attempt, { baseMs = 1000, maxMs = 30000, maxAttempts = 5 } = {}) {
  if (attempt >= maxAttempts) return { giveUp: true };
  return { giveUp: false, delayMs: Math.min(maxMs, baseMs * Math.pow(2, attempt)) };
}
