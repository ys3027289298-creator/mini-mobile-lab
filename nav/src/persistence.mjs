// 导航栈快照的持久化封装：可注入存储（默认内存），保存时打时间戳，读取时按年龄过滤。
//
// 快照只存真实页面（构造页不写），冷启动恢复时若太快/太旧/脏都返回 null，
// 由 enterFromPush 退回「按层级补全」。
import { SNAPSHOT_MAX_AGE_MS, snapshotUsable } from './policy.mjs';

export const NAV_SNAPSHOT_KEY = 'nav.stack';

export function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    keys() { return [...map.keys()]; },
  };
}

// store：任意实现 getItem/setItem/removeItem 的存储；默认内存。
// 保存的是 JSON 字符串，形如 { savedAt, stack: [{route, params}] }。
export function createNavPersistence({ storage = createMemoryStorage(), key = NAV_SNAPSHOT_KEY, now = () => Date.now() } = {}) {
  return {
    // nav 是 createNavStack() 的实例；写盘时机由调用方决定（切后台、页面隐藏、每次跳转后）。
    save(nav) {
      const snap = nav.snapshotWithTimestamp({ now });
      storage.setItem(key, JSON.stringify(snap));
      return snap;
    },
    // 读取：解析失败/缺时间戳/太旧/空栈都返回 null，调用方按补全处理。
    load({ maxAgeMs = SNAPSHOT_MAX_AGE_MS } = {}) {
      const raw = storage.getItem(key);
      if (!raw) return null;
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { return null; }
      const usable = snapshotUsable(parsed, { now, maxAgeMs });
      if (!usable.ok) return { usable: false, reason: usable.reason };
      return { usable: true, ...parsed, age: usable.age };
    },
    // 读取可直接交给 nav.enterFromPush 的 snapshot（无效时为 null）。
    loadSnapshot(opts = {}) {
      const r = this.load(opts);
      return r && r.usable ? { savedAt: r.savedAt, stack: r.stack } : null;
    },
    clear() { storage.removeItem(key); },
    get key() { return key; },
  };
}
