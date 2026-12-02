
// 轻提示：队列、去重、自动消失、优先级
export function createToast({ duration = 3000, maxQueue = 3, now = () => Date.now() } = {}) {
  const queue = [];
  let current = null;
  return {
    show(msg) {
      // 相同文案不重复弹，否则连点会刷屏
      if (current?.msg === msg || queue.some((q) => q.msg === msg)) return { ok: false, reason: 'duplicate' };
      const item = { msg, at: now() };
      if (!current) { current = item; return { ok: true, shown: true }; }
      if (queue.length >= maxQueue) return { ok: false, reason: 'queue_full' };
      queue.push(item);
      return { ok: true, shown: false, queued: queue.length };
    },
    tick() {
      if (current && now() - current.at >= duration) {
        current = queue.shift() ?? null;
        if (current) current.at = now();
        return { advanced: true, current };
      }
      return { advanced: false, current };
    },
    get current() { return current; },
    get pending() { return queue.length; },
  };
}

// 优先级：错误提示要打断当前提示，普通提示排队
export function shouldInterrupt(kind) {
  return kind === 'error' || kind === 'critical';
}

// 安全区偏移：提示不能压到刘海和底部横条
export function offsetFor({ top = 0, bottom = 0, place = 'top' }) {
  return place === 'top' ? { y: top } : { y: -bottom };
}
