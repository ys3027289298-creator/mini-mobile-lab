
// 崩溃与 ANR 归因：堆栈归一化、指纹聚合、阈值判定
export function normalizeStack(stack) {
  return String(stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/:\d+:\d+/g, '').replace(/@[0-9a-f]+/gi, '@x'))
    .join('\n');
}

export function fingerprint(stack) {
  const norm = normalizeStack(stack);
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) { h ^= norm.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// 同一指纹聚合成一条，用于排序处理优先级
export function aggregate(crashes) {
  const by = new Map();
  for (const c of crashes) {
    const f = fingerprint(c.stack);
    const e = by.get(f) ?? { fingerprint: f, count: 0, devices: new Set(), first: c.at, last: c.at, sample: c.stack };
    e.count++;
    e.devices.add(c.device ?? 'unknown');
    e.first = Math.min(e.first, c.at);
    e.last = Math.max(e.last, c.at);
    by.set(f, e);
  }
  return [...by.values()]
    .map((e) => ({ ...e, devices: e.devices.size }))
    .sort((a, b) => b.count - a.count);
}

// ANR：主线程阻塞超过阈值；采样间隔决定了最小可测时长
export function isANR(blockedMs, { thresholdMs = 5000 } = {}) {
  return blockedMs >= thresholdMs;
}
export function minDetectable(sampleMs) {
  if (!(sampleMs > 0)) return -1;
  return sampleMs * 2;
}
