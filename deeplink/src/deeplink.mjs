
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

// 未安装应用的兜底：应用商店链接
export function fallback(platform, { ios = '', android = '' } = {}) {
  if (platform === 'ios') return ios || null;
  if (platform === 'android') return android || null;
  return null;
}

// 重复跳转抑制：同一链接在窗口内只处理一次
export function createDeduper({ windowMs = 1000, now = () => Date.now() } = {}) {
  const last = new Map();
  return {
    accept(url) {
      const t = now();
      const prev = last.get(url);
      if (prev !== undefined && t - prev < windowMs) return false;
      last.set(url, t);
      return true;
    },
    reset() { last.clear(); },
  };
}
