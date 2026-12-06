
// 地理围栏：进出判定、滞回、停留时长、批量节流、定时复判、精度切换、端侧/服务端取舍

const METERS_PER_DEG = 111320;

// 点到围栏中心的距离：经度差要乘 cos(lat)，否则高纬度会明显偏大
export function distanceMeters(point, fence) {
  const dx = (point.lng - fence.lng) * Math.cos((fence.lat * Math.PI) / 180);
  const dy = point.lat - fence.lat;
  // 粗略换算：一度纬度约 111 公里
  return Math.sqrt(dx * dx + dy * dy) * METERS_PER_DEG;
}

// 圆形范围判定
export function inside(point, fence) {
  return distanceMeters(point, fence) <= fence.radius;
}

// 滞回：贴着边界来回走会反复触发，进出要用不同半径。
// 定位误差为 e 时进用 R-e、出用 R+e；带宽留一成余量，保证大于 2e
export function hysteresisRadii(fenceRadius, errorMeters, { margin = 1.1 } = {}) {
  if (!(fenceRadius > 0) || !(errorMeters >= 0) || !(margin >= 1)) return null;
  const halfBand = errorMeters * margin;
  if (halfBand > fenceRadius) return null;
  return {
    enterRadius: fenceRadius - halfBand,
    exitRadius: fenceRadius + halfBand,
    band: 2 * halfBand,
  };
}

// 滞回状态：两半径之间不改变状态，只有明确越过才切换
export function createState({ enterRadius, exitRadius }) {
  const state = new Map();
  return {
    update(id, distance) {
      const cur = state.get(id) ?? 'out';
      if (cur === 'out' && distance <= enterRadius) { state.set(id, 'in'); return { changed: true, to: 'in' }; }
      if (cur === 'in' && distance > exitRadius) { state.set(id, 'out'); return { changed: true, to: 'out' }; }
      return { changed: false, at: cur };
    },
    get(id) { return state.get(id) ?? 'out'; },
  };
}

// 定时复判：只靠「位置变化」事件时，静止的用户（在围栏边缘进来）永远不触发。
// 间隔按可接受延迟定，留两成给定位与计算，保证最坏通知延迟不超上限
export function checkInterval(maxLatencyMs, { headroom = 0.2 } = {}) {
  if (!(maxLatencyMs > 0) || !(headroom >= 0 && headroom < 1)) return -1;
  return Math.floor(maxLatencyMs * (1 - headroom));
}

// 是否该重新判定：位置变化够大走快路径，否则等定时器兜底
export function reevaluate({ movedMeters = 0, elapsedMs = 0 }, { moveThresholdMeters = 20, intervalMs = 48000 } = {}) {
  if (!(movedMeters >= 0) || !(elapsedMs >= 0)) return null;
  if (movedMeters >= moveThresholdMeters) return { run: true, reason: 'moved' };
  if (intervalMs > 0 && elapsedMs >= intervalMs) return { run: true, reason: 'timer' };
  return {
    run: false,
    reason: null,
    waitMs: intervalMs > 0 ? Math.max(0, intervalMs - elapsedMs) : 0,
  };
}

// 精度切换边界：低精度误差为 eLow 时，距离超过 R+eLow 才敢只靠基站/网络；
// 这一圈比围栏本身大一圈，避免在边界附近误判
export function accuracyBoundary(fenceRadius, lowAccuracyErrorMeters) {
  if (!(fenceRadius >= 0) || !(lowAccuracyErrorMeters >= 0)) return -1;
  return fenceRadius + lowAccuracyErrorMeters;
}

// 远低近高：高精度准但费电，低精度省电但只适合离围栏足够远处
export function accuracyFor(distance, boundaryMeters) {
  if (!(distance >= 0) || !(boundaryMeters > 0)) return null;
  return distance <= boundaryMeters ? 'high' : 'low';
}

// 三个数一次算齐：进出半径、复判间隔、精度边界
export function plan(fenceRadius, {
  highAccuracyErrorMeters = 50,
  lowAccuracyErrorMeters = 300,
  maxLatencyMs = 60000,
} = {}) {
  const radii = hysteresisRadii(fenceRadius, highAccuracyErrorMeters);
  const intervalMs = checkInterval(maxLatencyMs);
  const boundary = accuracyBoundary(fenceRadius, lowAccuracyErrorMeters);
  if (!radii || intervalMs < 0 || boundary < 0) return null;
  return {
    enterRadius: radii.enterRadius,
    exitRadius: radii.exitRadius,
    band: radii.band,
    intervalMs,
    accuracyBoundaryMeters: boundary,
  };
}

// 判定器：位置变化或定时器触发复判，输出与输入顺序一一对应，重放可复现
export function createTracker({
  fence,
  highAccuracyErrorMeters = 50,
  lowAccuracyErrorMeters = 300,
  maxLatencyMs = 60000,
  moveThresholdMeters = 20,
} = {}) {
  if (!fence || typeof fence !== 'object') return null;
  const radii = hysteresisRadii(fence.radius, highAccuracyErrorMeters);
  const intervalMs = checkInterval(maxLatencyMs);
  const boundary = accuracyBoundary(fence.radius, lowAccuracyErrorMeters);
  if (!radii || intervalMs < 0 || boundary < 0 || !(moveThresholdMeters > 0)) return null;

  const id = fence.id ?? 'fence';
  const state = createState(radii);
  let checks = 0;
  let lastAt = null;
  let lastDistance = null;

  return {
    observe(point, now) {
      const distance = distanceMeters(point, fence);
      const accuracy = accuracyFor(distance, boundary);
      let reason = null;

      if (lastAt === null) {
        reason = 'first';
      } else {
        // 和「上次真正判定过的距离」比，慢速漂移会累积，不会被单次小位移漏掉
        const movedMeters = Math.abs(distance - lastDistance);
        const elapsedMs = now - lastAt;
        if (movedMeters >= moveThresholdMeters) reason = 'moved';
        else if (elapsedMs >= intervalMs) reason = 'timer';
      }

      if (reason === null) return { changed: false, evaluated: false, distance, accuracy };

      checks++;
      lastAt = now;
      lastDistance = distance;
      const r = state.update(id, distance);
      return { ...r, evaluated: true, reason, distance, accuracy };
    },
    get state() { return state.get(id); },
    get checks() { return checks; },
    get lastDistance() { return lastDistance; },
  };
}

// 重放：同一串位置变化两次输入，触发序列必须完全相同
export function replay(samples, config) {
  if (!Array.isArray(samples)) return null;
  const tracker = createTracker(config);
  if (!tracker) return null;
  const triggers = [];
  for (const s of samples) {
    const r = tracker.observe(s, s.t);
    if (r.changed) triggers.push({ at: s.t, to: r.to, reason: r.reason });
  }
  return { triggers, checks: tracker.checks };
}

// 耗电与隐私：端侧判定省流量但持续高精度耗电；服务端判定省电但位置要出设备
export function strategyCost({ fixesPerHour = 0, mahPerFix = 0, uploadBytesPerFix = 0, sendsPosition = false } = {}) {
  if (!(fixesPerHour >= 0) || !(mahPerFix >= 0) || !(uploadBytesPerFix >= 0)) return null;
  const fixesPerDay = fixesPerHour * 24;
  const uploaded = sendsPosition ? fixesPerDay * uploadBytesPerFix : 0;
  return {
    batteryMahPerDay: fixesPerDay * mahPerFix,
    trafficBytesPerDay: uploaded,
    privacyBytesPerDay: uploaded,
  };
}

// 两项成本排序选一个：默认隐私优先（位置一旦离开设备就收不回来），耗电次之；
// 明确以续航为重时可传 { priority: 'battery' } 对调两项的先后
export function compareStrategies(local, remote, { priority = 'privacy' } = {}) {
  if (!validCost(local) || !validCost(remote)) return null;
  const [first, second] = priority === 'battery'
    ? ['batteryMahPerDay', 'privacyBytesPerDay']
    : ['privacyBytesPerDay', 'batteryMahPerDay'];

  for (const key of [first, second]) {
    if (local[key] < remote[key]) return { choose: 'local', order: ['local', 'remote'], reason: first };
    if (remote[key] < local[key]) return { choose: 'remote', order: ['remote', 'local'], reason: first };
  }
  return { choose: 'either', order: ['local', 'remote'], reason: 'tie' };
}

function validCost(c) {
  return Boolean(c)
    && Number.isFinite(c.batteryMahPerDay) && c.batteryMahPerDay >= 0
    && Number.isFinite(c.privacyBytesPerDay) && c.privacyBytesPerDay >= 0;
}

// 停留：进入后停留够久才算「到访」，路过不算
export function dwell(enteredAt, leftAt, { minMs = 60000 } = {}) {
  if (leftAt === null || leftAt === undefined) return { counted: false, open: true };
  const ms = leftAt - enteredAt;
  return { counted: ms >= minMs, ms };
}

// 节流：位置更新频率高，围栏计算要限速，但要保证「最后一次」不被丢
export function throttle(lastRunAt, now, { minIntervalMs = 10000 } = {}) {
  if (now - lastRunAt < minIntervalMs) return { run: false, wait: minIntervalMs - (now - lastRunAt) };
  return { run: true };
}
