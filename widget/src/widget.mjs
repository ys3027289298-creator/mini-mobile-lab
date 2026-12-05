
// 桌面小组件：数据刷新预算、模板填充、点击路由
export function refreshBudget({ systemLimit, used, intervalMs }) {
  if (!(intervalMs > 0)) return { ok: false, reason: 'bad_interval' };
  const left = systemLimit - used;
  const maxCalls = Math.floor(left / intervalMs);
  return { ok: maxCalls > 0, left, maxCalls };
}

// 模板：占位符替换，缺值要给空串而不是 undefined
export function render(template, data) {
  return String(template ?? '').replace(/\{\{(\w+)\}\}/g, (m, k) => {
    const v = data?.[k];
    return v === undefined || v === null ? '' : String(v);
  });
}

// 点击路由：深链到具体页面，参数要编码
export function deepLink(base, params = {}) {
  const q = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return q ? `${base}?${q}` : base;
}

// 过期：数据太旧要显示「已过期」而不是假装是新的
export function freshness(updatedAt, now, { staleMs = 600000 } = {}) {
  const age = now - updatedAt;
  if (age < 0) return { age: 0, stale: false };
  return { age, stale: age > staleMs };
}
