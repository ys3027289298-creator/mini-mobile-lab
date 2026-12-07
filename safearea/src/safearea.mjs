
// 安全区：内边距、刘海、键盘、横竖屏
export function insets(screen) {
  const top = screen.notch ? (screen.notchTop ?? 44) : 0;
  const bottom = screen.homeBar ? (screen.homeBarHeight ?? 34) : 0;
  return { top, bottom };
}

// 可用高度：屏幕高减上下安全区再减键盘
export function usable(screen, keyboard = 0) {
  const i = insets(screen);
  return { height: Math.max(0, screen.height - i.top - i.bottom - keyboard) };
}

// 横屏：横屏时刘海在左右，安全区要换边
export function rotate(screen, landscape) {
  if (!landscape) return insets(screen);
  const w = screen.notchWidth ?? 44;
  return { left: screen.notch ? w : 0, right: 0, top: 0, bottom: 0 };
}

// 最小高度：可用高度低于阈值就要滚动，阈值由一行内容的高度定出
export function needsScroll(usableHeight, minContent = 200) {
  return { scroll: usableHeight < minContent, left: usableHeight };
}

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

// 缓存键：型号加系统版本。键里少版本这一维，升级后型号没变就必然命中旧值
export function insetCacheKey(model, osVersion) {
  return `${model}@${osVersion}`;
}

// 失效判据只有一次字符串相等：版本变了就重新读，不做版本号大小比较
export function isCacheFresh(entry, osVersion) {
  return !!entry && entry.osVersion === String(osVersion);
}

// 保守默认：所有机型每个方向逐边取最大，宁可多留白也不压住操作栏
export function conservativeDefault(known = []) {
  return known.reduce((acc, x) => ({
    top: Math.max(acc.top, x.top ?? 0),
    right: Math.max(acc.right, x.right ?? 0),
    bottom: Math.max(acc.bottom, x.bottom ?? 0),
    left: Math.max(acc.left, x.left ?? 0),
  }), { ...ZERO_INSETS });
}

// 容器内边距按新四个值重算：上下加顶部和底部，左右加横向
export function containerPadding(i) {
  const top = i.top ?? 0, bottom = i.bottom ?? 0;
  const left = i.left ?? 0, right = i.right ?? 0;
  return {
    paddingTop: top,
    paddingBottom: bottom,
    paddingLeft: left,
    paddingRight: right,
    vertical: top + bottom,
    horizontal: left + right,
  };
}

// 保守默认的副作用：多出来的空白逐边差值，avg 即默认值减实际值的平均高度
export function fallbackOverhead(actual, fallback) {
  const sides = ['top', 'right', 'bottom', 'left'];
  const diff = Object.fromEntries(sides.map((s) => [s, Math.max(0, (fallback[s] ?? 0) - (actual[s] ?? 0))]));
  const avg = sides.reduce((a, s) => a + diff[s], 0) / sides.length;
  return { ...diff, avg };
}

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    keys: () => [...m.keys()],
  };
}

// 安全区缓存：读在渲染前，写在读之后；按最后使用时间做三十天淘汰
export function createInsetStore({ storage, fallback = ZERO_INSETS, now = () => Date.now(), ttlDays = 30 } = {}) {
  const s = storage ?? memoryStorage();
  const ttlMs = ttlDays * 24 * 60 * 60 * 1000;

  const readRow = (key) => {
    const raw = s.getItem(key);
    if (raw == null) return null;
    try { return JSON.parse(raw); } catch { return null; } // 缓存损坏按未命中处理
  };

  return {
    // 启动入口：先读再渲染。命中走缓存，版本变了读系统并回写，系统也读不到才用保守默认
    bootstrap(model, osVersion, readSystem) {
      const key = insetCacheKey(model, osVersion);
      const cached = readRow(key);
      if (isCacheFresh(cached, osVersion)) {
        cached.lastUsedAt = now();
        s.setItem(key, JSON.stringify(cached));
        return { insets: cached.insets, source: 'cache' };
      }
      let insets = null;
      try { insets = readSystem?.(model, osVersion) ?? null; } catch { insets = null; }
      if (!insets) return { insets: { ...fallback }, source: 'fallback' };
      this.put(model, osVersion, insets);
      return { insets, source: 'system' };
    },
    put(model, osVersion, insets) {
      const key = insetCacheKey(model, osVersion);
      s.setItem(key, JSON.stringify({ osVersion: String(osVersion), insets, lastUsedAt: now() }));
      return key;
    },
    // 清理判据：最后使用时间超过三十天，时长由机型更新频率定出
    evictStale(at = now()) {
      const removed = [];
      for (const key of s.keys()) {
        const row = readRow(key);
        if (row && at - row.lastUsedAt <= ttlMs) continue;
        s.removeItem(key);
        removed.push(key);
      }
      return removed;
    },
    entries() {
      return s.keys().map((key) => ({ key, ...readRow(key) })).filter((r) => r.osVersion !== undefined);
    },
  };
}

// 回传统计：把读到的值按四元组聚成分布，服务端据此定默认值，改动不再等客户端发版
export function buildReport(entries = []) {
  const counts = new Map();
  for (const e of entries) {
    const sig = ['top', 'right', 'bottom', 'left'].map((k) => `${k}=${e.insets[k] ?? 0}`).join(';');
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  return {
    samples: entries.length,
    distribution: [...counts.entries()].map(([signature, count]) => ({ signature, count })),
  };
}

// 默认值取值：服务端适配表优先（可随升级即时更新），取不到再退回本地保守默认
export function resolveFallback({ remoteTable, model, local }) {
  const remote = remoteTable?.[model] ?? remoteTable?.['*'];
  return remote ? { insets: remote, source: 'remote' } : { insets: { ...local }, source: 'local' };
}
