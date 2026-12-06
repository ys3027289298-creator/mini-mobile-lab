
// 失败上报：刷失败时本地先记一条，等网络恢复后批量上报。
// 日志必须带手机型号与系统版本，否则没法按机型定位。
// 用 network 模块的离线队列与网络状态，这里只做「失败事件 → 日志 → 批量」。
import { createOfflineQueue, createNetState } from '../../network/src/network.mjs';
import { canonicalString, fnv1a } from './canonical.mjs';

export function createFailureLog({
  now = () => Date.now(),
  max = 200,
  batchSize = 20,
  model = 'unknown',
  osVersion = 'unknown',
  vendor = 'stock',
} = {}) {
  const queue = createOfflineQueue({ now, max });
  const net = createNetState();
  const device = { model, osVersion, vendor };

  return {
    // 刷卡失败：立刻落一条带机型/版本号的日志。key 由内容确定，
    // 同一次失败重复上报不会进两条。
    record(failure) {
      const entry = {
        ...device,
        at: now(),
        reason: failure?.reason ?? 'unknown',
        route: failure?.route ?? 'unknown',
        active: failure?.active,
        seAuthorized: failure?.seAuthorized,
        sector: failure?.sector ?? null,
      };
      const key = fnv1a(canonicalString({
        at: entry.at, reason: entry.reason, route: entry.route, model, osVersion, sector: entry.sector,
      }));
      return queue.push({ key, payload: entry });
    },
    reportNet(ok) { return net.report(ok); },
    get online() { return net.state === 'online' && queue.online; },
    sync() { queue.setOnline(net.state === 'online'); return queue.online; },
    // 网络恢复后按批上报：每批至多 batchSize 条，整批成功才出队，失败留队。
    async flush(send) {
      this.sync();
      if (!queue.online) return { sent: 0, batches: 0, left: queue.size() };
      let sent = 0;
      let batches = 0;
      while (queue.size() > 0) {
        const batch = queue.select(batchSize);
        try {
          await send(batch.map((x) => x.payload));
        } catch {
          return { sent, batches, left: queue.size(), failedBatch: batch.length };
        }
        queue.drop(batch.length);
        sent += batch.length;
        batches += 1;
      }
      return { sent, batches, left: queue.size() };
    },
    size() { return queue.size(); },
    peek() { return queue.peek(); },
    get device() { return { ...device }; },
  };
}
