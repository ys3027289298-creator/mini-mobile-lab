
// 标签页：切换缓存、懒加载、角标、最大数量
export function createTabs({ maxTabs = 5 } = {}) {
  const tabs = [];
  const cached = new Set();
  return {
    open(id, { cache = true } = {}) {
      if (tabs.includes(id)) { if (cache) cached.add(id); return { ok: true, existed: true }; }
      if (tabs.length >= maxTabs) return { ok: false, reason: 'too_many', shouldClose: tabs[0] };
      tabs.push(id);
      if (cache) cached.add(id);
      return { ok: true, existed: false };
    },
    close(id) {
      const i = tabs.indexOf(id);
      if (i < 0) return false;
      tabs.splice(i, 1);
      cached.delete(id);
      return true;
    },
    // 关闭非缓存页才丢状态，缓存页切走保留
    shouldKeepState(id) { return cached.has(id); },
    // 角标：数字累加，超过 99 显示 99+
    badge(id, n) {
      const v = Math.max(0, n);
      return { tab: id, text: v > 99 ? '99+' : String(v), has: v > 0 };
    },
    get list() { return [...tabs]; },
    get count() { return tabs.length; },
  };
}

// 切换：目标页第一次进要等加载，缓存过的直接显示
export function switchTo(id, cached) {
  return cached ? { instant: true } : { instant: false, needLoad: true };
}
