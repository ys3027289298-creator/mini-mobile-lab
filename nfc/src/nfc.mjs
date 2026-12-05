
// 近场通信：标签识别、会话超时、数据读取分段、防重复读
export function classify(tech) {
  const kinds = Array.isArray(tech) ? tech : [tech];
  if (kinds.includes('ndef')) return 'tag';
  if (kinds.includes('iso-dep')) return 'card';
  if (kinds.includes('felica')) return 'transit';
  return 'unknown';
}

// 会话：标签离开就失效，超时也要失效，避免拿着一次会话一直读
export function sessionState(session, now, { timeoutMs = 5000 } = {}) {
  if (!session) return 'none';
  if (session.closedAt) return 'closed';
  if (now - session.openedAt >= timeoutMs) return 'expired';
  return 'open';
}

// 分段读：一次读不完，要按偏移一直读到结束，且不能越界
export function readChunk(total, offset, chunkSize) {
  if (offset >= total) return { data: 0, next: null, done: true };
  const n = Math.min(chunkSize, total - offset);
  return { data: n, next: offset + n, done: offset + n >= total };
}

// 防重复：同一次贴近会在几毫秒内触发多次回调，要去抖
export function dedupe(lastReadAt, now, { windowMs = 500 } = {}) {
  if (lastReadAt !== null && now - lastReadAt < windowMs) return { skip: true };
  return { skip: false, at: now };
}
