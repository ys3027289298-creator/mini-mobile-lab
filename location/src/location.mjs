
// 定位上报：前台按位移阈值触发、后台走系统能力、耗电净收益判据
// 设计约束：
// 1. 阈值由定位精度的噪声定出，相对经验值 20m 误差不超过两成，且同一条轨迹重放结果一致
// 2. 后台不自行轮询（超频会被系统降级成「显著位置变化」），省电模式下改心跳
// 3. 调阈值要看净收益：省下的上报耗电为正才改

const R_EARTH_M = 6371000;

// 实测工作点：20m 阈值可砍掉约九成静止上报；静止触发率是线下实测字段，不由模型推导
export const DEFAULT_THRESHOLD_M = 20;
export const EMPIRICAL_STATIC_CUT = 0.9;

// 高精度模式同时拉 GPS/基站/WiFi，实测耗电约为普通模式的三倍
export const HIGH_ACCURACY_MULTIPLIER = 3;

// 后台「显著位置变化」的典型粒度：一次回调可能就是几百米，轨迹必然出现折角
export const SLC_SPACING_M = 500;
// 省电模式下系统会掐后台唤醒，定位触发不可靠，改用心跳保活
export const SAVER_HEARTBEAT_MS = 15 * 60 * 1000;
// 前台也不能永久静默：骑手在线状态需要兜底心跳
export const DEFAULT_MAX_GAP_MS = 5 * 60 * 1000;

// 阈值档位：公比 sqrt(2) 的精确几何阶梯，20m 落在档上。
// 几何阶梯保证任一档位邻域的吸附误差上界为 sqrt(sqrt(2))-1 ≈ 18.9%，小于两成，
// 同时采样时机的轻微抖动不会换档。不取整数，避免相邻档实际公比漂移吃掉余量
const THRESHOLD_LADDER = [5, 7.07, 10, 14.14, 20, 28.28, 40, 56.57, 80, 113.14, 160];

// 大圆距离，输入经纬度，输出米
export function haversineM(a, b) {
  if (![a?.lat, a?.lng, b?.lat, b?.lng].every((n) => Number.isFinite(n))) return -1;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

// 噪声地板：取精度序列的分位数（默认 p75），比均值抗突发漂移。
// 定位接口给的 accuracy 是米级圆误差，静止抖动的量级由它刻画
export function noiseFloorM(accuracySamples, { q = 0.75 } = {}) {
  if (!Array.isArray(accuracySamples) || !accuracySamples.length) return -1;
  const xs = accuracySamples.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!xs.length || !(q > 0 && q <= 1)) return -1;
  const pos = (xs.length - 1) * q;
  const lo = Math.floor(pos);
  const frac = pos - lo;
  return xs[lo] + (xs[lo + 1] !== undefined ? (xs[lo + 1] - xs[lo]) * frac : 0);
}

// 吸附到几何阶梯：对数空间取最近档，量化误差有上界（约 18%，小于两成）
export function snapThreshold(rawM) {
  if (!(Number.isFinite(rawM) && rawM > 0)) return -1;
  let best = THRESHOLD_LADDER[0];
  for (const rung of THRESHOLD_LADDER) {
    if (Math.abs(Math.log(rung) - Math.log(rawM)) < Math.abs(Math.log(best) - Math.log(rawM))) best = rung;
  }
  return best;
}

// 阈值 = k × 噪声地板。两次定位各自带噪，相对位置噪声约 sqrt(2)σ，k 取 2 留余量，
// 静止噪声越不过阈值、真实位移又能触发；再夹紧到可用区间并吸附档位
export function deriveThresholdM(accuracySamples, { k = 2, q = 0.75, minM = 5, maxM = 200 } = {}) {
  const noise = noiseFloorM(accuracySamples, { q });
  if (noise < 0 || !(k > 0)) return -1;
  const raw = Math.min(maxM, Math.max(minM, k * noise));
  // 吸附后可能越过夹紧边界，再夹一次，保证输出恒在 [minM, maxM]
  return Math.min(maxM, Math.max(minM, snapThreshold(raw)));
}

// 前台上报状态机：首点必报，之后位移过阈值报，超时兜底心跳报，其余静默。
// 纯序列驱动、不读墙钟，同一条轨迹重放两次必然得到同一组上报
export function createLocationReporter(params = {}) {
  if (!params || typeof params !== 'object') return null;
  const { thresholdM, maxGapMs = DEFAULT_MAX_GAP_MS } = params;
  if (!(thresholdM > 0) || !(maxGapMs > 0)) return null;
  let anchor = null;
  let lastReportTs = null;
  let reportCount = 0;
  return {
    ingest(fix) {
      if (!fix || !Number.isFinite(fix.ts)) return { report: false, reason: 'invalid' };
      if (anchor === null) {
        anchor = fix; lastReportTs = fix.ts; reportCount++;
        return { report: true, reason: 'start' };
      }
      const moved = haversineM(anchor, fix);
      if (moved < 0) return { report: false, reason: 'invalid' };
      let reason = 'skip';
      if (moved >= thresholdM) reason = 'distance';
      else if (fix.ts - lastReportTs >= maxGapMs) reason = 'heartbeat';
      if (reason !== 'skip') {
        anchor = fix; lastReportTs = fix.ts; reportCount++;
        return { report: true, reason, movedM: moved };
      }
      return { report: false, reason, movedM: moved };
    },
    get reportCount() { return reportCount; },
    get anchor() { return anchor; },
  };
}

// 单次定位耗电：启动成本 + 开启时长 × 维持功耗，再乘精度模式系数
export function fixEnergyMah(params = {}) {
  if (!params || typeof params !== 'object') return -1;
  const { startCostMah, onMs, holdPowerMahPerMs, accuracyMode = 'balanced' } = params;
  if (![startCostMah, onMs, holdPowerMahPerMs].every((n) => Number.isFinite(n) && n >= 0)) return -1;
  const mult = accuracyMode === 'high' ? HIGH_ACCURACY_MULTIPLIER
    : accuracyMode === 'balanced' ? 1 : -1;
  if (mult < 0) return -1;
  return (startCostMah + onMs * holdPowerMahPerMs) * mult;
}

// 一个时间窗内的定位总耗电：E = 启动次数 × 单次启动成本 + 开启总时长 × 维持功耗。
// 间隔短于单次会话时长时硬件来不及关断，会话自动合并成一次长会话——
// 这正是「多个短请求不如一个长请求」的硬件来源，也是频率与耗电非线性的来源
export function planEnergyMah(params = {}) {
  if (!params || typeof params !== 'object') return -1;
  const {
    horizonMs, intervalMs, sessionMs,
    startCostMah, holdPowerMahPerMs,
    accuracyMode = 'balanced', mergeSessions = true,
  } = params;
  const nums = [horizonMs, intervalMs, sessionMs, startCostMah, holdPowerMahPerMs];
  if (!nums.every((n) => Number.isFinite(n) && n >= 0) || intervalMs <= 0 || horizonMs <= 0) return -1;
  const mult = accuracyMode === 'high' ? HIGH_ACCURACY_MULTIPLIER
    : accuracyMode === 'balanced' ? 1 : -1;
  if (mult < 0 || sessionMs < 0) return -1;
  let starts;
  let onMs;
  if (mergeSessions && intervalMs < sessionMs) {
    starts = 1;
    onMs = horizonMs;
  } else {
    starts = Math.floor(horizonMs / intervalMs);
    onMs = starts * sessionMs;
  }
  return (starts * startCostMah + onMs * holdPowerMahPerMs) * mult;
}

// 净收益判据：(旧上报数 - 新上报数) × 单次定位耗电 - 额外成本。
// 净收益严格为正才值得调阈值；持平或为负都返回 worthIt=false
export function netBenefit(params = {}) {
  if (!params || typeof params !== 'object') return null;
  const { oldReports, newReports, fixCostMah, extraCostMah = 0 } = params;
  if (![oldReports, newReports, fixCostMah, extraCostMah].every((n) => Number.isFinite(n) && n >= 0)) return null;
  const savedMah = (oldReports - newReports) * fixCostMah;
  const netMah = savedMah - extraCostMah;
  return { savedMah, extraCostMah, netMah, worthIt: netMah > 0 };
}

// 后台轮询快于系统下限会被直接降级成显著位置变化，自行轮询没有意义
export function wouldBeDemoted(intervalMs, { bgFloorMs = 5 * 60 * 1000 } = {}) {
  if (!(Number.isFinite(intervalMs) && intervalMs > 0) || !(bgFloorMs > 0)) return null;
  return intervalMs < bgFloorMs;
}

// 前后台策略选择：
// 前台距离触发；后台只挂系统的显著位置变化；省电模式连唤醒都不可靠，退成心跳。
// 后台申请高精度一律驳回——三倍耗电且系统照样降级，配送导航需要高精度时只在前台开
export function selectStrategy(params = {}) {
  if (!params || typeof params !== 'object') return null;
  const {
    appState = 'foreground',
    powerSaver = false,
    accuracyMode = 'balanced',
    deliveryActive = false,
  } = params;
  if (!['foreground', 'background'].includes(appState)) return null;
  if (!['balanced', 'high'].includes(accuracyMode)) return null;
  if (appState === 'foreground') {
    return {
      trigger: 'distance',
      selfPolling: true,
      thresholdM: DEFAULT_THRESHOLD_M,
      accuracyMode: deliveryActive ? accuracyMode : 'balanced',
      downgraded: false,
    };
  }
  if (powerSaver) {
    return {
      trigger: 'heartbeat',
      selfPolling: false,
      locationWake: false,
      heartbeatMs: SAVER_HEARTBEAT_MS,
      accuracyMode: 'balanced',
      downgraded: accuracyMode === 'high',
      reason: 'saver-restricts-wakeups',
    };
  }
  return {
    trigger: 'significant-change',
    selfPolling: false,
    minSpacingM: SLC_SPACING_M,
    accuracyMode: 'balanced',
    downgraded: accuracyMode === 'high',
    reason: 'os-background-limit',
  };
}
