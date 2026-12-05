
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

// 预算分配：按各时段历史打开次数分，而不是平均撒开
// 历史全空时退化为均分；用 Hamilton 法取整，先给 floor 再按小数余量补齐
export function allocateBudget({ budget, slots }) {
  if (!Number.isInteger(budget) || budget < 0) return { ok: false, reason: 'bad_budget' };
  if (!Array.isArray(slots) || slots.length === 0) return { ok: false, reason: 'bad_slots' };
  if (budget === 0) {
    return { ok: true, allocations: slots.map((s) => ({ slot: s.slot, opens: s.opens ?? 0, share: 0 })) };
  }
  const opens = slots.map((s) => Math.max(0, s.opens ?? 0));
  const totalOpens = opens.reduce((a, b) => a + b, 0);
  // 没有历史数据可依时才均分
  const weights = totalOpens === 0 ? opens.map(() => 1) : opens;
  const weightSum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (budget * w) / weightSum);
  const floors = exact.map(Math.floor);
  let left = budget - floors.reduce((a, b) => a + b, 0);
  // 小数部分从大到小各补 1；余量比槽位多时循环再补一轮
  const order = exact
    .map((e, i) => i)
    .sort((a, b) => exact[b] - floors[b] - (exact[a] - floors[a]));
  let k = 0;
  while (left > 0) {
    floors[order[k % order.length]] += 1;
    left -= 1;
    k += 1;
  }
  return {
    ok: true,
    allocations: slots.map((s, i) => ({ slot: s.slot, opens: opens[i], share: floors[i] })),
  };
}

// 主动通知：只有变化落到小组件展示的字段上才重绘，其余变化忽略
// 这条通道不经过系统的刷新预算
export function shouldRedraw(prev, next, fields) {
  if (!Array.isArray(fields) || fields.length === 0) {
    return { redraw: false, reason: 'no_fields', changed: [] };
  }
  const changed = fields.filter((f) => String(prev?.[f] ?? '') !== String(next?.[f] ?? ''));
  return changed.length ? { redraw: true, changed } : { redraw: false, changed: [] };
}

// 应用侧通知器：数据变化时主动通知小组件重绘，计数独立于刷新预算
export function createWidgetNotifier(fields, { onRedraw } = {}) {
  let snapshot = null;
  let redraws = 0;
  return {
    // 同一份数据重放两次，结论必须一致
    push(state) {
      if (snapshot === null) {
        snapshot = { ...state };
        return { redraw: false, reason: 'first_sync', changed: [] };
      }
      const r = shouldRedraw(snapshot, state, fields);
      if (r.redraw) {
        redraws += 1;
        onRedraw?.(r.changed);
        snapshot = { ...state };
      }
      return r;
    },
    get redrawCount() { return redraws; },
  };
}

const DAY_MS = 86400000;

// 统一时间来源：小组件和后台任务都用服务器返回的时间戳
// 设备相对 UTC 的时区偏移显式传入；各自取当前时间正是跨零点差一天的根因
export function dayKey(serverTs, { tzOffsetMin = 0 } = {}) {
  if (!Number.isFinite(serverTs)) return null;
  // 先按偏移把时间戳折算成当地的「自 1970-01-01 起的天数」
  // civil-from-days 以 0000-03-01 为第 0 天，需平移 719468 天
  const z = Math.floor((serverTs + tzOffsetMin * 60000) / DAY_MS) + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097; // 纪元内第几天 [0, 146096]
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100)); // 年内第几天，1 月 1 日为 0
  const mp = Math.floor((5 * doy + 2) / 153); // 3 月起算的月份序 [0, 11]
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  if (m <= 2) y += 1;
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  return `${y}-${mm}-${dd}`;
}

// 时区对齐：同一条服务器时间戳，在设备时区和服务器时区分别落在哪一天
// 小组件展示以设备日为准；两侧 key 不一致就是跨零点差一天的现场
export function alignWidgetDay(serverTs, { serverOffsetMin = 0, deviceOffsetMin = 0 } = {}) {
  const serverDay = dayKey(serverTs, { tzOffsetMin: serverOffsetMin });
  const widgetDay = dayKey(serverTs, { tzOffsetMin: deviceOffsetMin });
  return { serverDay, widgetDay, sameDay: serverDay === widgetDay };
}

// 重放确定性：同一份输入（模板、服务器时间戳、数据、时区）任何时候渲染结果一致
// 不读时钟、不读环境，所有时间来自入参
export function widgetView({ template, fields, state, serverTs, tzOffsetMin = 0 }) {
  const view = { date: dayKey(serverTs, { tzOffsetMin }) };
  for (const f of fields) view[f] = state?.[f] ?? null;
  return { date: view.date, fields: view, text: render(template, view) };
}

// 疏密取舍：刷新密则数据新但耗电。把全天预算换算成平均数据年龄（半个周期的等待）
// budget=0 时年龄等于全天——正是「桌面永远是启动那天数据」的反例
export function expectedStaleMs(budget, { windowMs = DAY_MS } = {}) {
  if (!(budget > 0)) return windowMs;
  return windowMs / budget / 2;
}

// 在可接受的最大平均年龄内选最少的刷新次数：够新且不浪费预算
export function chooseRefreshes({ budget, maxStaleMs, windowMs = DAY_MS }) {
  if (!(maxStaleMs > 0)) return { ok: false, reason: 'bad_stale' };
  const need = Math.ceil(windowMs / (2 * maxStaleMs));
  const chosen = Math.min(need, budget);
  return { ok: chosen > 0, need, chosen, withinBudget: need <= budget };
}

// 两种实现对照：应用主动推送 vs 小组件定时拉取
// 推送不耗系统预算但依赖应用在前台；拉取受预算约束但不依赖应用活着
export function refreshStrategy({ appActive, budgetLeft }) {
  if (appActive) return { mode: 'push', note: '应用在前台，主动通知重绘，不耗预算' };
  if (budgetLeft > 0) return { mode: 'pull', note: '应用不在，走系统预算定时拉取' };
  return { mode: 'none', note: '预算已尽且应用不在，保持现值并标注过期' };
}
