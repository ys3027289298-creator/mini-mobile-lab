
// 两种恢复方式的对照测算：
//   A 内存快照    进程内直接读，最快；进程被杀就没了。
//   B 本地存储    JSON 落盘 + fsync，跨进程存活；读写有延迟。
// 各算一次「恢复速度」与「存活范围」，按这两项归一化排序选一个。
import { canonicalClone } from './canonical.mjs';

// 压测/运行时用同样的常量：单位 ms。可注入时钟执行，结论换一组数字就换。
export const RESTORE_LATENCY = Object.freeze({
  memory: { writeMs: 0.1, readMs: 0.1, perStateByteMs: 0.000002 }, // ≈ 2ns/byte
  local: { writeMs: 4, readMs: 8, perStateByteMs: 0.00004 }, // ≈ 40ns/byte（JSON + fsync）
});

// 存活范围：页面级快照只在进程内存里，进程被杀即丢；本地存储跨进程，直到被清理才丢。
export function survivalOf(mode, { killRate = 0 } = {}) {
  const rate = Math.max(0, Math.min(1, Number(killRate) || 0));
  if (mode === 'memory') return 1 - rate;
  if (mode === 'local') return 1;
  return 0;
}

export function latencyOf(mode, stateBytes = 0) {
  const c = RESTORE_LATENCY[mode];
  if (!c) return { writeMs: Infinity, readMs: Infinity, bytes: stateBytes };
  const bytes = Math.max(0, Number(stateBytes) || 0);
  const sizeCost = c.perStateByteMs * bytes;
  return { writeMs: c.writeMs + sizeCost, readMs: c.readMs + sizeCost, bytes };
}

// 三项指标的完整评估：恢复耗时 = 写 + 读；存活概率；归一化评分（低者优）。
export function evaluateRestoreModes({ stateBytes = 0, killRate = 0, modes = ['memory', 'local'] } = {}) {
  const rows = modes.map((mode) => {
    const latency = latencyOf(mode, stateBytes);
    return { mode, latency, restoreMs: latency.writeMs + latency.readMs, survival: survivalOf(mode, { killRate }) };
  });
  const maxMs = Math.max(...rows.map((r) => (Number.isFinite(r.restoreMs) ? r.restoreMs : 0)));
  const ranked = [...rows].sort((a, b) => {
    // 主排序：存活范围；相等时按恢复速度；再相等按模式名字典序，保证确定性。
    if (a.survival !== b.survival) return b.survival - a.survival;
    if (a.restoreMs !== b.restoreMs) return a.restoreMs - b.restoreMs;
    return a.mode.localeCompare(b.mode);
  }).map((r) => ({
    ...r,
    // 分数越低越好：耗时越短越好、存活概率越高越好，各自归一化后取和。
    score: maxMs > 0 ? (r.restoreMs / maxMs) + (1 - r.survival) : 1 - r.survival,
  }));
  return { ranked, chosen: ranked[0].mode, stateBytes, killRate };
}

// 写回时机：内存模式可以每帧写；本地模式要节流且异步，否则滚动时落盘会卡顿。
export function writePolicy(mode, { scrollPerFrame = 0 } = {}) {
  if (mode === 'memory') return { everyFrame: true, throttleMs: 0, asyncWrite: false };
  if (mode === 'local') {
    const heavy = scrollPerFrame > 1;
    return { everyFrame: !heavy, throttleMs: heavy ? 16 : 0, asyncWrite: true };
  }
  return { everyFrame: false, throttleMs: Infinity, disabled: true };
}

export function snapshotToBytes(snapshot) {
  return new TextEncoder().encode(JSON.stringify(canonicalClone(snapshot))).length;
}
