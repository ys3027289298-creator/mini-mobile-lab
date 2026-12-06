
// 日历：月视图网格、周起始、跨月补白
export function monthGrid(year, month, { weekStart = 0 } = {}) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lead = (first.getUTCDay() - weekStart + 7) % 7;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

// 事件落格：跨天的事件要在每一天都出现
export function eventsOn(events, year, month, day) {
  const t0 = Date.UTC(year, month - 1, day);
  const t1 = t0 + 86400000 - 1;
  return events.filter((e) => e.start <= t1 && e.end >= t0);
}

// 冲突：同一时段两个事件要么并排要么叠放，不能都不处理
export function conflicts(events) {
  const sorted = [...events].sort((a, b) => a.start - b.start);
  const out = [];
  for (const e of sorted) {
    const hit = out.filter((o) => o.end > e.start && e.end > o.start);
    out.push({ ...e, conflictWith: hit.map((o) => o.id) });
  }
  return out;
}

// 周数：按 ISO 规则，跨年第一周要含当年第一个周四
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
}
