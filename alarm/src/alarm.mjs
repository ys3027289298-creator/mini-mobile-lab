
// 闹钟：按本地时间响。触发时刻 = 本地时分 + 时区偏移。
// 设定存客户端本地并同步一份到数据库（换手机可恢复）；
// 存的是本地时分与重复规则，时区不随设定冻结——每次排程时取系统当前时区。
// 反例：只在设定时记录一次时区，之后再不更新（跨区后必错）。
const MIN = 60000;

// 下次触发：hour/minute 是本地墙钟时间，offsetMinutes 是系统当前时区偏移（相对 UTC，分钟）
export function nextTrigger(now, hour, minute, { repeat = [], offsetMinutes = 0 } = {}) {
  const localNow = now + offsetMinutes * MIN;
  const base = new Date(localNow);
  for (let d = 0; d < 8; d++) {
    const localT = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + d, hour, minute);
    const at = localT - offsetMinutes * MIN; // 本地时刻换算回绝对时刻
    if (at <= now) continue;
    if (repeat.length === 0) return { at, once: true };
    // 重复规则存星期几，星期按本地算，不以服务端/UTC 星期为准
    const wd = new Date(localT).getUTCDay();
    if (repeat.includes(wd)) return { at, once: false };
  }
  return { at: null };
}

// 贪睡：每次贪睡推迟固定间隔，次数有上限
export function snooze(originalAt, count, { intervalMs = 5 * 60000, max = 3 } = {}) {
  if (count >= max) return { at: null, reason: "max_snooze" };
  return { at: originalAt + (count + 1) * intervalMs, next: count + 1 };
}

// 时区事件归约：时区取值由系统当前设置定出。
// 飞行途中手机可能连上多个时区，每换一次都重算会把闹钟推来推去——
// 飞行模式期间只记下最新时区不重算；网络从飞行模式恢复视为落地，以落地时区为准。
// 纯函数：同一串事件重放两次，得到同样的状态时区，进而同样的响铃时刻。
export function reduceTimezoneEvent(state, event) {
  switch (event.type) {
    case "airplane_mode_on":
      return { ...state, inFlight: true, pendingOffset: null };
    case "timezone_change":
      if (state.inFlight) return { ...state, pendingOffset: event.offsetMinutes };
      return { ...state, offsetMinutes: event.offsetMinutes };
    case "network_restored":
      if (!state.inFlight) return state;
      return {
        offsetMinutes: state.pendingOffset ?? state.offsetMinutes,
        inFlight: false,
        pendingOffset: null,
      };
    default:
      return state;
  }
}

export function replayTimezoneEvents(initialOffsetMinutes, events) {
  return events.reduce(reduceTimezoneEvent, {
    offsetMinutes: initialOffsetMinutes,
    inFlight: false,
    pendingOffset: null,
  });
}

// 两条路对照：按本地时间 vs 按绝对时刻加提醒。
// 各算一次准确性与复杂度（0~1，越高越准/越复杂），照这两个指标挑一条。
export const STRATEGIES = {
  localTime: {
    accuracy: 0.95, // 符合直觉：7 点就是本地 7 点
    complexity: 0.6, // 要处理换区：时区来源、落地判断、重复基准
    use: "闹钟等本地作息",
  },
  absolutePlusReminder: {
    accuracy: 0.5, // 时刻绝对准，但墙钟时间随换区漂移，靠提醒补救
    complexity: 0.2, // 存一次时间戳即可
    use: "跨时区会议",
  },
};

export function pickStrategy(kind) {
  return kind === "meeting" ? "absolutePlusReminder" : "localTime";
}

// 跳过：法定节假日不响，节后第一天补响；日期按本地时区算
export function skipHolidays(at, holidays, { timezone = 0 } = {}) {
  const d = new Date(at + timezone * 60000).toISOString().slice(0, 10);
  return { skip: holidays.includes(d), date: d };
}
