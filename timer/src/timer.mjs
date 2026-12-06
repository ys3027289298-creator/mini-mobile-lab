
// 计时器：倒计时、后台补偿、多实例、精度
export function tick(remaining, elapsed, { paused = false } = {}) {
  if (paused) return { remaining, done: false };
  const next = Math.max(0, remaining - elapsed);
  return { remaining: next, done: next === 0 };
}

// 后台补偿：系统挂起期间定时器不走，恢复时要按真实时间补
export function compensate(startedAt, now, duration) {
  const passed = now - startedAt;
  const left = Math.max(0, duration - passed);
  return { remaining: left, done: left === 0 };
}

// 多实例：每个计时器独立，不能用全局单例，否则开第二个会把第一个冲掉
export function createRegistry() {
  const timers = new Map();
  return {
    start(id, duration, now) {
      if (timers.has(id)) return { ok: false, reason: "exists" };
      timers.set(id, { startedAt: now, duration });
      return { ok: true };
    },
    stop(id) { return { ok: timers.delete(id) }; },
    get(id) { return timers.get(id) ?? null; },
    get size() { return timers.size; },
  };
}

// 精度：显示用整秒，内部用毫秒，避免每秒掉一毫秒
export function display(ms) {
  const s = Math.ceil(ms / 1000);
  return { minutes: Math.floor(s / 60), seconds: s % 60 };
}
