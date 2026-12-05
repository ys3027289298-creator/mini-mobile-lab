
// 标签页保活：保活数量按「用户平均停留的标签页数」定出，而不是拍一个固定的 2。
// 保活多则切换快、内存占用高；少则反之。用内存压力动态调整：
//   压力低 → 上限放大到「平均停留 × 1.5」；中 → 平均停留 × 1.0；
//   高 → 平均停留 × 0.75；告急 → 只留当前页。另有绝对上限 8 页，
//   防止「无限保活、开十个标签页把内存耗光」。
import { KEEPALIVE_LIMITS, MEMORY_PRESSURE } from './constants.mjs';

export const PRESSURE_ORDER = Object.freeze(['low', 'medium', 'high', 'critical']);

function normalizePressure(pressure) {
  return PRESSURE_ORDER.includes(pressure) ? pressure : 'medium';
}

function distinctPages(switches) {
  const pages = new Set();
  for (const s of switches) {
    if (!s) continue;
    const from = s.from ?? s[0];
    const to = s.to ?? s[1];
    if (from !== undefined && from !== null) pages.add(from);
    if (to !== undefined && to !== null) pages.add(to);
  }
  return pages;
}

// 平均停留的标签页数：按会话分组，每段使用涉及的不同标签页数取平均。
// 同一标签来回跳只算一页；没有 session 标记时退化为整段 trace 的不同页数。
export function averageDwell(switches = []) {
  const bySession = new Map();
  let hasSession = false;
  for (const s of switches) {
    if (!s) continue;
    if (s.session !== undefined && s.session !== null) {
      hasSession = true;
      if (!bySession.has(s.session)) bySession.set(s.session, []);
      bySession.get(s.session).push(s);
    }
  }
  if (!hasSession) return distinctPages(switches).size;
  let total = 0;
  for (const group of bySession.values()) total += distinctPages(group).size;
  return bySession.size > 0 ? total / bySession.size : 0;
}

// 窗口口径的平均停留：最近 W 次切换涉及的不同标签页数（W = 目标保活量），
// 取所有位置的均值。适合在线滚动更新，不需要等会话结束。
export function windowedDwell(switches = [], windowSize = 8) {
  const n = Math.max(1, Math.floor(windowSize));
  if (!switches.length) return 0;
  const values = [];
  for (let i = 0; i < switches.length; i += 1) {
    values.push(distinctPages(switches.slice(Math.max(0, i - n + 1), i + 1)).size);
  }
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// 由「平均停留的标签页数」定出保活数量：基数 = 四舍五入的平均停留（至少 1），
// 再按内存压力缩放，最后受总标签页数与绝对上限约束。
export function keepAliveCount({ averageDwellPages = 1, pressure = 'medium', tabCount = Infinity, limits = KEEPALIVE_LIMITS } = {}) {
  const p = normalizePressure(pressure);
  const dwell = Number(averageDwellPages) || 1;
  const base = Math.max(1, Math.round(dwell));
  let n;
  if (p === 'critical') n = 1;
  else n = Math.max(1, Math.floor(base * MEMORY_PRESSURE[p].keepFactor));
  if (Number.isFinite(tabCount) && tabCount > 0) n = Math.min(n, Math.floor(tabCount));
  n = Math.min(n, limits.maxKeepAlive);
  return Math.max(limits.minKeepAlive, n);
}

// 保活的页面集合：最近使用的 N 页，当前页即使超出也必须保留。
export function keepAliveSet({ pages = [], current, capacity = 1 } = {}) {
  const cap = Math.max(1, Math.floor(capacity));
  const ordered = [...new Set(pages)];
  if (current !== undefined && current !== null) {
    const i = ordered.indexOf(current);
    if (i >= 0) ordered.splice(i, 1);
    ordered.push(current);
  }
  const keep = ordered.slice(-cap);
  return { keep, evict: ordered.slice(0, Math.max(0, ordered.length - cap)), capacity: cap };
}

// 内存压力观测：最近 K 次采样里「超过高水位」的比例。
export function pressureFromSamples(samples = [], { highWaterRatio = 0.8, windowSize = 10 } = {}) {
  const tail = samples.slice(-Math.max(1, windowSize));
  if (!tail.length) return 'low';
  const over = tail.filter((s) => {
    const ratio = Number.isFinite(s?.ratio) ? s.ratio : (s?.used ?? 0) / (s?.limit ?? 1);
    return ratio >= highWaterRatio;
  }).length;
  return pressureFromRatio(over / tail.length);
}

export function pressureFromRatio(overRatio) {
  const r = Math.max(0, Math.min(1, Number(overRatio) || 0));
  if (r >= 0.75) return 'critical';
  if (r >= 0.5) return 'high';
  if (r >= 0.25) return 'medium';
  return 'low';
}

// 一行式：从切换 trace 直接算出保活数量（下一步就是按它建 LRU）。
export function decideKeepAlive(switches, { pressure = 'medium', tabCount, windowSize = 8, method = 'session' } = {}) {
  const dwell = method === 'window' ? windowedDwell(switches, windowSize) : averageDwell(switches);
  const count = keepAliveCount({ averageDwellPages: dwell, pressure, tabCount });
  return { dwellPages: dwell, pressure: normalizePressure(pressure), keepAlive: count, method };
}

// 保活的内存代价：容量 × 单页常驻内存。用于和「固定 2」及「无限保活」对照。
export function keepAliveMemory(capacity, { pageBytes = 6 * 1024 * 1024 } = {}) {
  const cap = Math.max(0, Math.floor(capacity));
  return { pages: cap, pageBytes, bytes: cap * pageBytes };
}
