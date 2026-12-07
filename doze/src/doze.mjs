
// 后台限制：休眠判定、白名单、任务延后、唤醒
export function inDoze(ctx) {
  if (ctx.charging) return { doze: false, reason: "charging" };
  if (ctx.screenOn) return { doze: false, reason: "screen_on" };
  if (ctx.moving) return { doze: false, reason: "moving" };
  return { doze: true };
}

// 白名单：只有用户显式加入的才能突破休眠，不能靠应用自己申请
export function allowlisted(pkg, list) {
  return { allowed: (list ?? []).includes(pkg) };
}

// 延后：休眠期间的任务要推迟到维护窗口，窗口由系统给
export function defer(task, window) {
  if (!window) return { defer: false, reason: "no_window" };
  return { defer: true, at: window.start };
}

// 唤醒：闹钟类的要能唤醒，普通任务不行，类型由任务声明定出
export function canWake(kind) {
  return { wake: ["alarm", "call"].includes(kind) };
}
