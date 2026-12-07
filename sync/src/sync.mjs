
// 后台同步：额度申请、时机覆盖、断点续传、策略取舍

// 额度：系统允许的后台执行额度必须显式申请，批多少由系统调度策略定，各厂商不一样
export function requestQuota(policy, requestedMs) {
  const grantedMs = Math.max(0, Math.min(requestedMs, policy.maxGrantMs));
  return { grantedMs, denied: grantedMs === 0 };
}

// 用满：批下来的额度要排满传输，数据没传完而额度没用完就是浪费
export function planChunks({ pendingBytes, chunkBytes, quotaMs, msPerChunk }) {
  const affordable = Math.floor(quotaMs / msPerChunk);
  const needed = Math.ceil(pendingBytes / chunkBytes);
  const chunks = Math.min(affordable, needed);
  return {
    chunks,
    usedMs: chunks * msPerChunk,
    leftBytes: Math.max(0, pendingBytes - chunks * chunkBytes),
  };
}

// 时机：定时器保底，系统广播兜底；广播唤醒那一次是免费的，不占额度
export const TRIGGERS = ["timer", "broadcast"];

export function onTrigger(kind) {
  if (!TRIGGERS.includes(kind)) return { sync: false, reason: "unknown_trigger" };
  // 两种时机都挂同步：一个保底一个兜底，额度用完了广播那次还能传
  return { sync: true, costQuota: kind === "timer" };
}

// 续传：位置由已确认的字节数定出；被掐断的块标记失败，只重传未确认的部分
export function createTransfer({ totalBytes, chunkBytes }) {
  let confirmed = 0;
  let inflight = null;
  return {
    begin() {
      if (confirmed >= totalBytes) return { done: true };
      const length = Math.min(chunkBytes, totalBytes - confirmed);
      inflight = { offset: confirmed, length };
      return { done: false, offset: confirmed, length };
    },
    // 只累加已确认的字节，确认到哪下次就从哪续
    ack(bytes) {
      if (!inflight) return { ok: false, reason: "no_inflight" };
      const n = Math.min(bytes, inflight.length);
      confirmed += n;
      inflight = n === inflight.length ? null : { offset: confirmed, length: inflight.length - n };
      return { ok: true, confirmed };
    },
    // 掐断：在传的块标记失败，确认位置不动，不会从头重传
    abort() {
      if (!inflight) return { ok: false, reason: "no_inflight" };
      inflight = null;
      return { ok: true, resumeAt: confirmed };
    },
    get confirmed() { return confirmed; },
    get done() { return confirmed >= totalBytes; },
  };
}

// 取舍：定时拉与被动推各算一次及时性与耗电，照这两个指标挑一条
export function pickStrategy(candidates) {
  const scored = candidates.map((c) => ({ ...c, score: c.timeliness - c.power }));
  // 同分按名字序，保证重放结果稳定
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { pick: scored[0].name, score: scored[0].score };
}

// 验收：额度的申请、时机的覆盖、续传的位置，三项误差都不超过两成
export function evaluate(metrics, expected, tol = 0.2) {
  const errors = {};
  let pass = true;
  for (const k of Object.keys(expected)) {
    const err = expected[k] === 0
      ? (metrics[k] === 0 ? 0 : Infinity)
      : Math.abs(metrics[k] - expected[k]) / Math.abs(expected[k]);
    errors[k] = err;
    if (err > tol) pass = false;
  }
  return { pass, errors };
}

// 重放：同一段后台时间重放两次要给同样的同步结果
// 不读时钟、不取随机数，事件全部外给，结果只由输入定出
export function replay(period, policy = { maxGrantMs: 30000 }) {
  const transfer = createTransfer({
    totalBytes: period.pendingBytes,
    chunkBytes: period.chunkBytes,
  });
  let quotaMs = 0;
  let syncs = 0;
  for (const ev of period.events) {
    if (ev.type === "grant") {
      quotaMs += requestQuota(policy, ev.requestedMs).grantedMs;
      continue;
    }
    if (ev.type === "abort") { transfer.abort(); continue; }
    if (ev.type !== "trigger") continue;
    const t = onTrigger(ev.kind);
    if (!t.sync) continue;
    syncs++;
    while (!transfer.done) {
      if (t.costQuota) {
        if (quotaMs < period.msPerChunk) break;
        quotaMs -= period.msPerChunk;
      }
      const chunk = transfer.begin();
      if (chunk.done) break;
      transfer.ack(chunk.length);
    }
    // 掐断：这次唤醒传到一半被系统挂起，在传的块标记失败
    if (ev.cut && !transfer.done) {
      transfer.begin();
      transfer.abort();
    }
  }
  return {
    syncedBytes: transfer.confirmed,
    leftBytes: period.pendingBytes - transfer.confirmed,
    quotaLeftMs: quotaMs,
    syncs,
    done: transfer.done,
  };
}
