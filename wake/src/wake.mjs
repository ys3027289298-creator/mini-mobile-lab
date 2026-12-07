
// 唤醒锁：持有、释放、超时、优先级
export function acquire(locks, req) {
  const held = locks.filter((l) => l.tag === req.tag);
  if (req.exclusive && locks.length > 0) return { ok: false, reason: "busy" };
  if (locks.some((l) => l.exclusive)) return { ok: false, reason: "exclusive_held" };
  return { ok: true, locks: [...locks, { ...req, at: req.at ?? 0 }] };
}

export function release(locks, tag) {
  const next = locks.filter((l) => l.tag !== tag);
  return { ok: next.length !== locks.length, locks: next };
}

// 超时：拿到锁不释放会一直耗电，超时之后要自动回收
export function expire(locks, now, { maxMs = 600000 } = {}) {
  const kept = locks.filter((l) => now - l.at <= maxMs);
  return { kept, expired: locks.length - kept.length };
}

// 优先级：屏幕锁高于网络锁，冲突时保留高的
export function rank(tag) {
  const table = { screen: 3, audio: 2, network: 1 };
  return { rank: table[tag] ?? 0 };
}
