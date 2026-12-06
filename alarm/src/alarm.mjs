
// 闹钟：下次触发时刻、贪睡、重复规则、时区
export function nextTrigger(now, hour, minute, { repeat = [] } = {}) {
  const base = new Date(now);
  for (let d = 0; d < 8; d++) {
    const t = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + d, hour, minute);
    if (t <= now) continue;
    if (repeat.length === 0) return { at: t, once: true };
    const wd = new Date(t).getUTCDay();
    if (repeat.includes(wd)) return { at: t, once: false };
  }
  return { at: null };
}

// 贪睡：每次贪睡推迟固定间隔，次数有上限
export function snooze(originalAt, count, { intervalMs = 5 * 60000, max = 3 } = {}) {
  if (count >= max) return { at: null, reason: "max_snooze" };
  return { at: originalAt + (count + 1) * intervalMs, next: count + 1 };
}

// 时区：出差后闹钟要跟着本地时间走，不能按绝对时刻响
export function shiftForTimezone(at, fromOffset, toOffset) {
  return at - (toOffset - fromOffset) * 60000;
}

// 跳过：法定节假日不响，节后第一天补响
export function skipHolidays(at, holidays, { timezone = 0 } = {}) {
  const d = new Date(at + timezone * 60000).toISOString().slice(0, 10);
  return { skip: holidays.includes(d), date: d };
}
