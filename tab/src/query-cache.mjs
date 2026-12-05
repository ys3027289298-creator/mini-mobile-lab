
// 数据缓存：键 = 接口 + 参数序列化，与页面实例无关。
// 旧实现按 pageId 缓存，页面一重建实例就换了，缓存永远命中不了。
import { canonicalString } from './canonical.mjs';

// 键的组成：`接口?规范化参数`。参数按 canonicalize 的写法序列化，
// 书写顺序 / 键顺序不同但内容相同的查询落到同一个键上。
export function cacheKey(endpoint, params = {}) {
  return `${endpoint}?${canonicalString(params ?? {})}`;
}

export function parseCacheKey(key) {
  const s = String(key ?? '');
  const i = s.indexOf('?');
  if (i < 0) return { endpoint: s, params: {} };
  let params = {};
  try { params = JSON.parse(s.slice(i + 1)); } catch { params = {}; }
  return { endpoint: s.slice(0, i), params };
}

// 同 key 的在飞请求合流：页面重建时同一个查询还在路上，直接复用它，不重复打网络。
export function createRequestDeduper() {
  const inflight = new Map();
  return {
    run(key, factory) {
      if (inflight.has(key)) return inflight.get(key);
      const p = Promise.resolve().then(factory);
      inflight.set(key, p);
      p.finally(() => { if (inflight.get(key) === p) inflight.delete(key); }).catch(() => {});
      return p;
    },
    get size() { return inflight.size; },
    has(key) { return inflight.has(key); },
  };
}

export function createQueryCache({ capacity = 100, ttlMs = Infinity, now = () => Date.now() } = {}) {
  // key -> { value, promise, expiredAt, ready }
  const entries = new Map();
  const order = [];
  const deduper = createRequestDeduper();
  let hits = 0;
  let misses = 0;

  const touch = (key) => {
    const i = order.indexOf(key);
    if (i >= 0) order.splice(i, 1);
    order.push(key);
  };
  const drop = (key) => {
    entries.delete(key);
    const i = order.indexOf(key);
    if (i >= 0) order.splice(i, 1);
  };
  const isExpired = (entry) => entry.expiredAt <= now();
  // 只淘汰已经完成的条目，在飞请求保留，避免把正在合流的请求一起扔掉。
  const evictIfNeeded = () => {
    while (entries.size > capacity && order.length) {
      let idx = order.findIndex((k) => entries.get(k)?.ready);
      if (idx < 0) idx = 0;
      if (!entries.get(order[idx])?.ready) break;
      drop(order[idx]);
    }
  };

  const store = (key, value) => {
    entries.set(key, { value, promise: Promise.resolve(value), expiredAt: now() + ttlMs, ready: true });
    touch(key);
    evictIfNeeded();
  };

  return {
    key: cacheKey,

    // 读穿：命中（含在飞合流）不调用 fetcher；未命中才请求，成功结果按 key 落缓存。
    async get(endpoint, params, fetcher) {
      const key = cacheKey(endpoint, params);
      const entry = entries.get(key);
      if (entry && !isExpired(entry)) {
        touch(key);
        if (entry.ready) { hits += 1; return { ok: true, value: entry.value, fromCache: true, shared: false, key }; }
        // 同一 key 有请求在飞：复用它的 promise，不再发第二次网络
        hits += 1;
        try { return { ok: true, value: await entry.promise, fromCache: false, shared: true, key }; }
        catch (error) { return { ok: false, error, key }; }
      }
      if (entry) drop(key);
      misses += 1;
      const promise = deduper.run(key, () => Promise.resolve().then(fetcher).then(
        (value) => { store(key, value); return value; },
        (error) => { drop(key); throw error; },
      ));
      entries.set(key, { value: undefined, promise, expiredAt: now() + ttlMs, ready: false });
      touch(key);
      // 入表后再启动，避免 fetcher 里同步 return 时拿不到在飞条目
      try {
        const value = await promise;
        return { ok: true, value, fromCache: false, shared: false, key };
      } catch (error) {
        drop(key);
        return { ok: false, error, key };
      }
    },

    // 同步写入（首屏预取结果、测试桩）
    set(endpoint, params, value) {
      const key = cacheKey(endpoint, params);
      store(key, value);
      return key;
    },
    peek(endpoint, params) {
      const key = cacheKey(endpoint, params);
      const entry = entries.get(key);
      if (!entry || !entry.ready || isExpired(entry)) return undefined;
      touch(key); // 读也是一次访问，刷新 LRU 顺序
      return entry.value;
    },
    has(endpoint, params) {
      const key = cacheKey(endpoint, params);
      const entry = entries.get(key);
      return Boolean(entry && !isExpired(entry));
    },
    invalidate(endpoint, params) {
      const key = params === undefined ? cacheKey(endpoint, {}) : cacheKey(endpoint, params);
      drop(key);
      return key;
    },
    clear() { entries.clear(); order.length = 0; },
    get size() { return entries.size; },
    get stats() { return { size: entries.size, hits, misses, inflight: deduper.size }; },
  };
}
