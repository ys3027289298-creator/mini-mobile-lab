
// 弱网：离线队列、指数退避、状态切换、队列去重
export function createOfflineQueue({ now = () => Date.now(), max = 100 } = {}) {
  const items = [];
  let online = true;
  return {
    setOnline(v) { online = v; return online; },
    get online() { return online; },
    push(req) {
      if (items.length >= max) return { ok: false, reason: 'full' };
      if (req.key && items.some((i) => i.key === req.key)) return { ok: false, reason: 'duplicate' };
      items.push({ ...req, at: now() });
      return { ok: true, size: items.length };
    },
    // 恢复在线后按序冲洗，失败的留队
    async flush(send) {
      if (!online) return { sent: 0, left: items.length };
      let sent = 0;
      while (items.length) {
        const head = items[0];
        try { await send(head); items.shift(); sent++; }
        catch { break; }
      }
      return { sent, left: items.length };
    },
    size() { return items.length; },
    peek() { return items[0] ?? null; },
    // 取队首 n 条看，不出队：批量上报时先取一批，确认成功后再 drop
    select(n) { return items.slice(0, Math.max(0, n)); },
    drop(n) { items.splice(0, Math.max(0, Math.min(n, items.length))); return items.length; },
  };
}

// 网络状态判定：连续失败到阈值判离线，连续成功恢复
export function createNetState({ failThreshold = 3, okThreshold = 2 } = {}) {
  let fails = 0, oks = 0, state = 'online';
  return {
    report(ok) {
      if (ok) { fails = 0; oks++; }
      else { oks = 0; fails++; }
      if (!ok && fails >= failThreshold) state = 'offline';
      if (ok && oks >= okThreshold) state = 'online';
      return state;
    },
    get state() { return state; },
  };
}
