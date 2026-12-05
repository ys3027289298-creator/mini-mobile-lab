
// 蓝牙：扫描去重、连接状态、重连退避、MTU 分片
export function mergeScan(prev, incoming) {
  const m = new Map(prev.map((d) => [d.id, d]));
  for (const d of incoming) {
    const old = m.get(d.id);
    // 同一个设备会被反复扫到，更新信号强度与时间，不要重复加
    m.set(d.id, old ? { ...old, ...d, count: (old.count ?? 1) + 1 } : { ...d, count: 1 });
  }
  return [...m.values()];
}

// 连接：状态只能按合法路径迁移
const NEXT = { idle: ['scanning'], scanning: ['connecting', 'idle'], connecting: ['connected', 'idle'], connected: ['idle'] };
export function transition(from, to) {
  return (NEXT[from] ?? []).includes(to) ? { ok: true } : { ok: false, from, to };
}

// 重连：失败要退避，且总次数有上限，否则一直占着射频
export function backoff(attempt, { baseMs = 500, maxMs = 30000, maxAttempts = 5 } = {}) {
  if (attempt >= maxAttempts) return { giveUp: true, attempts: attempt };
  return { giveUp: false, delayMs: Math.min(maxMs, baseMs * Math.pow(2, attempt)) };
}

// 分片：单包能带的字节受 MTU 限制，要按可用载荷切
export function fragment(data, mtu, { headerBytes = 3 } = {}) {
  const payload = Math.max(1, mtu - headerBytes);
  const bytes = Buffer.from(data);
  const out = [];
  for (let i = 0; i < bytes.length; i += payload) out.push(bytes.subarray(i, i + payload));
  return out;
}
