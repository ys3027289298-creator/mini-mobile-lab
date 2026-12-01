
// 推送：去重、合并窗口、静默时段、到达率估算
export function createPushQueue({ mergeWindowMs = 5000, now = () => Date.now() } = {}) {
  const pending = new Map();
  const sent = new Set();
  return {
    enqueue(msg) {
      if (msg.id && sent.has(msg.id)) return { ok: false, reason: 'duplicate' };
      const key = msg.group ?? msg.id ?? String(Math.random());
      const cur = pending.get(key);
      // 同一分组在窗口内合并成一条，只保留最新
      if (cur && now() - cur.at < mergeWindowMs) {
        pending.set(key, { msg, at: now(), merged: (cur.merged ?? 0) + 1 });
        return { ok: true, merged: true };
      }
      pending.set(key, { msg, at: now(), merged: 0 });
      return { ok: true, merged: false };
    },
    drain() {
      const out = [...pending.values()].map((e) => ({ ...e.msg, mergedCount: e.merged }));
      for (const e of pending.values()) if (e.msg.id) sent.add(e.msg.id);
      pending.clear();
      return out;
    },
    size() { return pending.size; },
  };
}

// 静默时段：在这段时间内不打扰
export function inQuietHours(hour, { from = 22, to = 8 } = {}) {
  if (hour < 0 || hour > 23) return null;
  return from <= to ? (hour >= from && hour < to) : (hour >= from || hour < to);
}

// 到达率：投递数除以目标数，低于阈值要排查
export function arrivalRate(delivered, targeted) {
  if (targeted <= 0 || delivered < 0) return -1;
  return delivered / targeted;
}
