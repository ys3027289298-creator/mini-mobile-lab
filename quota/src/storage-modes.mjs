
// 两种消息存储架构的对照测算：
//   A full-local-db     全部消息（正文+附件+索引+临时）都存本地数据库：离线可用率高，但本地占用大；
//   B recent-local-server 本地只存最近一段（窗口由查看频率决定），更早的消息从服务端拉：省空间，但窗口外离线看不了。
// 每个架构各算一次「本地存储占用」和「离线可用率」，再按确定性规则排序选一个。

import { DAY_MS, DEFAULT_CAP_RATIO, deviceCapBytes, messageFootprint } from './retention.mjs';

// 历史查看行为的年龄分布（占比），与 bench 脚本里的确定性抽样口径一致：
// 大部分查看落在最近 7 天，其次 30 天内，少量翻到 90 天以前。
export const DEFAULT_VIEW_AGE_BANDS = Object.freeze([
  { maxAgeDays: 7, share: 0.62 },
  { maxAgeDays: 30, share: 0.24 },
  { maxAgeDays: 90, share: 0.09 },
  { maxAgeDays: Number.POSITIVE_INFINITY, share: 0.05 },
]);

/**
 * 离线可用率：viewEvents 形如 [{ ageDays }]（一次历史查看），
 * isLocal(event) 判断该次查看的目标消息是否在本地。
 * @returns {{total:number, offline:number, rate:number}}
 */
export function offlineAvailability(viewEvents = [], isLocal) {
  let offline = 0;
  for (const event of viewEvents) {
    if (isLocal(event)) offline += 1;
  }
  const total = viewEvents.length;
  return { total, offline, rate: total > 0 ? offline / total : 0 };
}

function modeMetrics(id, name, localRecords, capBytes) {
  const footprint = messageFootprint(localRecords);
  return {
    id,
    name,
    recordCount: localRecords.length,
    localBytes: footprint.totalBytes,
    caliber: footprint,
    capBytes: Number.isFinite(capBytes) ? capBytes : null,
    capUtilization: Number.isFinite(capBytes) && capBytes > 0 ? footprint.totalBytes / capBytes : null,
    fitsCap: Number.isFinite(capBytes) ? footprint.totalBytes <= capBytes : true,
    offline: { total: 0, offline: 0, rate: 0 },
  };
}

/**
 * 对两种架构各算一次占用与离线可用率。
 * @param {object} p
 * @param {Array} p.history 全量消息记录（含 createdAt 与全口径字节分量）
 * @param {Array} [p.viewEvents] 历史查看事件 [{ ageDays }]
 * @param {number} [p.now] 基准时间
 * @param {number} [p.windowDays=30] 架构 B 的本地最近窗口（一般取 retentionDaysForFrequency 的结果）
 * @param {number} [p.availableBytes] 目标设备可用空间；给了才算比例上限与 fitsCap
 * @param {number} [p.capRatio=DEFAULT_CAP_RATIO]
 * @returns {{now:number, windowDays:number, capBytes:number|null, modes:Array}}
 */
export function evaluateStorageModes({
  history = [],
  viewEvents = [],
  now = Date.now(),
  windowDays = 30,
  availableBytes = null,
  capRatio = DEFAULT_CAP_RATIO,
} = {}) {
  const capBytes = availableBytes != null ? deviceCapBytes({ availableBytes, ratio: capRatio }) : Number.POSITIVE_INFINITY;

  const ageDaysOf = (record) => (now - record.createdAt) / DAY_MS;
  const recent = history.filter((record) => ageDaysOf(record) <= windowDays);

  const full = modeMetrics('full-local-db', '全部存本地数据库', history, capBytes);
  const recentMode = modeMetrics('recent-local-server', '本地最近一段 + 更早服务端拉取', recent, capBytes);

  // 架构 A：所有年龄的消息都在本地，任何一次历史查看都能离线满足。
  full.offline = offlineAvailability(viewEvents, () => true);
  // 架构 B：只有年龄不超过窗口的查看能离线满足；窗口外需要网络拉服务端。
  recentMode.offline = offlineAvailability(viewEvents, (event) => event.ageDays <= windowDays);

  return { now, windowDays, capBytes: Number.isFinite(capBytes) ? capBytes : null, modes: [full, recentMode] };
}

/**
 * 按两项指标排序选架构。规则固定、可复现：
 *  1. 硬约束优先：本地占用必须装得下设备比例上限，否则该架构在目标设备上会反复触发清理（正是反馈里的故障）；
 *  2. 都装得下时，离线可用率高者胜（体验优先）；
 *  3. 离线率相同，本地占用小者胜（省空间）；
 *  4. 都装不下时，超容倍数小者胜（交给类型权重清理引擎兜底的代价更小）。
 * @returns {{ranked:Array, chosen:object, rule:string}}
 */
export function rankStorageModes(evaluation) {
  const modes = evaluation.modes;
  const ranked = [...modes].sort((a, b) => {
    if (a.fitsCap !== b.fitsCap) return a.fitsCap ? -1 : 1;
    if (a.fitsCap) {
      if (a.offline.rate !== b.offline.rate) return b.offline.rate - a.offline.rate;
      return a.localBytes - b.localBytes;
    }
    return (a.capUtilization ?? Number.POSITIVE_INFINITY) - (b.capUtilization ?? Number.POSITIVE_INFINITY);
  });
  return {
    ranked,
    chosen: ranked[0] ?? null,
    rule: '先按比例上限做硬约束筛选；可行方案按离线可用率降序、本地占用升序；都超容时按超容倍数升序。',
  };
}

/**
 * 把字节数格式化成可读字符串（报告/探针输出用）。
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '∞';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
