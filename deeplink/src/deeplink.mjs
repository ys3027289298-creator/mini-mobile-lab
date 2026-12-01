
// 深链的默认时间参数，三个数的由来见 README。
// 兜底超时：白屏上界 = 一次请求 + 一次跳转，取请求 1500ms、跳转 300ms，留余量定 1800ms。
// 暂存有效期：登录耗时分位（P90 约 4 分钟），取 300s。
// 去重窗口：系统「应用内点分享又把自己唤起」的往返约 0.5~1s，取 800ms。
export const DEFAULT_TIMINGS = {
  fallbackTimeoutMs: 1800,
  pendingTtlMs: 300_000,
  dedupWindowMs: 800,
};

// 白屏上界：兜底先做一次网络判断，再跳一次。
// 上界 = 请求超时 + 跳转耗时；兜底超时取这个和，所以最多白屏 fallbackTimeoutMs。
export function whiteScreenBound({ requestMs = 1500, redirectMs = 300 } = {}) {
  if (!(requestMs >= 0) || !(redirectMs >= 0)) return -1;
  return requestMs + redirectMs;
}

// 深链：解析、参数校验、未安装兜底、重复跳转抑制
export function parse(url) {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(String(url ?? ''));
  if (!m) return null;
  const params = {};
  if (m[4]) {
    for (const kv of m[4].split('&')) {
      if (!kv) continue;
      const i = kv.indexOf('=');
      const k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
      const v = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1));
      params[k] = v;
    }
  }
  return { scheme: m[1].toLowerCase(), host: m[2], path: m[3] || '/', params };
}

// 路由表匹配：路径参数
export function route(link, table) {
  if (!link) return null;
  for (const r of table) {
    if (r.host && r.host !== link.host) continue;
    const rp = (r.path ?? '/').split('/').filter(Boolean);
    const lp = link.path.split('/').filter(Boolean);
    if (rp.length !== lp.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < rp.length; i++) {
      if (rp[i].startsWith(':')) params[rp[i].slice(1)] = lp[i];
      else if (rp[i] !== lp[i]) { ok = false; break; }
    }
    if (ok) return { name: r.name, params: { ...params, ...link.params } };
  }
  return null;
}

// 未安装应用的兜底：有应用商店就跳商店，否则落落地页。
// 结果只由 platform/store/landing 决定，不看来源，重放必然得到同一页。
export function fallback(platform, { ios = '', android = '', landing = '' } = {}) {
  const store = platform === 'ios' ? ios : platform === 'android' ? android : '';
  return store || landing || null;
}

// 登录前暂存目标页：键用深链的原始 URL，登录完成按同一 URL 取回。
// 过期的不再取回，调用方回首页；有效期下限防止慢登录丢目标，上限防止旧目标串号。
export function createPendingStore({ ttlMs = DEFAULT_TIMINGS.pendingTtlMs, now = () => Date.now() } = {}) {
  const items = new Map();
  return {
    save(url, target) {
      const key = String(url);
      items.set(key, { url: key, target, at: now() });
      return { url: key, target };
    },
    // 取回即消费；过期视同没有，返回 null
    take(url) {
      const key = String(url);
      const e = items.get(key);
      if (!e) return null;
      items.delete(key);
      if (now() - e.at >= ttlMs) return null;
      return { url: e.url, target: e.target };
    },
    peek(url) {
      const e = items.get(String(url));
      if (!e || now() - e.at >= ttlMs) return null;
      return { url: e.url, target: e.target };
    },
    prune() {
      const t = now();
      for (const [k, e] of items) if (t - e.at >= ttlMs) items.delete(k);
      return items.size;
    },
    size() { return items.size; },
    reset() { items.clear(); },
  };
}

// 重复跳转抑制：去重键是「链接 + 落地页」，不是只看时间。
// 两个不同深链落在同一页仍然各算各的；同一链接第二次点击才被吃掉。
export function createDeduper({ windowMs = DEFAULT_TIMINGS.dedupWindowMs, now = () => Date.now() } = {}) {
  const last = new Map();
  const keyOf = (url, landing = '') => `${url}\u0000${landing}`;
  return {
    accept(url, landing = '') {
      const key = keyOf(url, landing);
      const t = now();
      const prev = last.get(key);
      if (prev !== undefined && t - prev < windowMs) return false;
      last.set(key, t);
      return true;
    },
    reset() { last.clear(); },
  };
}

// 入口去重：来源等于自身时直接丢弃（应用内分享又被自己唤起）；
// 拿不到来源的系统只能靠短窗口，键仍是「链接 + 落地页」。
export function createEntryGate({
  self = '',
  windowMs = DEFAULT_TIMINGS.dedupWindowMs,
  now = () => Date.now(),
} = {}) {
  const deduper = createDeduper({ windowMs, now });
  return {
    accept({ url, landing = '', source } = {}) {
      if (self && source === self) return { ok: false, reason: 'self' };
      if (source) return { ok: true, deduped: false };
      const ok = deduper.accept(url, landing);
      return ok ? { ok: true, deduped: false } : { ok: false, reason: 'duplicate' };
    },
    reset() { deduper.reset(); },
  };
}
