
// 配送轨迹：抽稀、过滤、平滑、坐标系判定
// 三个阈值都不能拍脑袋，分别由定位精度、可接受最大偏差、合理速度上限定出
import { gcjDelta } from './crs.mjs';

// 抽稀阈值 = 精度半径的两倍。
// 定位点本身带着 10~30m 的噪声，固定 5m 的阈值比精度还小，
// 会把噪声当成真实位移全画出来；阈值放到 2 倍精度尺度，噪声才被抹平。
// 精度取中位数：个别室内飞点的大精度不会把整条轨迹的阈值带偏。
export function simplifyThreshold(points) {
  const acc = points.map((p) => p.accuracy).filter((a) => Number.isFinite(a) && a > 0).sort((a, b) => a - b);
  if (!acc.length) return 0;
  const mid = acc.length >> 1;
  const median = acc.length % 2 ? acc[mid] : (acc[mid - 1] + acc[mid]) / 2;
  return 2 * median;
}

// 精度过滤：室内卫星信号弱、切到基站定位，精度会劣化到几百米。
// 精度差于「可接受的最大偏差」的点直接丢弃。阈值是业务可接受偏差，不是固定值。
// 取舍：过滤狠则轨迹干净但断线、松则连续但抖；断线可以补、抖动没法修，宁可断。
export function filterByAccuracy(points, maxAcceptableError) {
  if (!(maxAcceptableError > 0)) throw new Error('maxAcceptableError 必须为正数');
  const kept = [];
  const dropped = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i].accuracy;
    if (Number.isFinite(a) && a > 0 && a <= maxAcceptableError) kept.push(points[i]);
    else dropped.push(i);
  }
  return { kept, dropped };
}

// 速度异常：不能只看距离突变——配送员真的骑车，单看距离会把正常骑行误判。
// 要同时看距离和时间、算出速度，超过合理速度上限才算异常。
// dt 为 0 时：位置没变不算异常，位置变了物理上不可能，按异常处理。
// 以上一个保留点为基准，连续飞点不会被互相「洗白」。
export function filterBySpeed(points, maxSpeed) {
  if (!(maxSpeed > 0)) throw new Error('maxSpeed 必须为正数');
  const kept = [];
  const anomalies = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!kept.length) { kept.push(p); continue; }
    const prev = kept[kept.length - 1];
    const dt = (p.t - prev.t) / 1000;
    const d = pointDistance(prev, p);
    const speed = dt > 0 ? d / dt : (d > 0 ? Infinity : 0);
    if (speed > maxSpeed) anomalies.push({ index: i, speed, dt, distance: d });
    else kept.push(p);
  }
  return { kept, anomalies };
}

// 抽稀（丢点）：相邻位移低于阈值的点丢掉，保真但点数变少。
// 阈值由 simplifyThreshold 从精度定出，不再由缩放级别或固定值定。
export function decimate(points, minDist) {
  const out = [];
  for (const p of points) {
    if (!out.length || pointDistance(p, out[out.length - 1]) >= minDist) out.push(p);
  }
  return out;
}

// 滤波（改点）：点一个不丢，但坐标是按精度加权的局部平均算出来的。
// 与抽稀对照：点多、连续，但值不是原始观测。
export function smoothFilter(points, window = 3) {
  if (window < 1 || !Number.isInteger(window)) throw new Error('window 必须为正整数');
  const half = window >> 1;
  return points.map((_, i) => {
    const lo = Math.max(0, i - half);
    const hi = Math.min(points.length, i + half + 1);
    const neighbors = points.slice(lo, hi);
    const weights = neighbors.map((p) => 1 / Math.max(p.accuracy || 1, 1e-9));
    const wSum = weights.reduce((a, b) => a + b, 0);
    const mix = (key) => neighbors.reduce((acc, p, j) => acc + p[key] * weights[j], 0) / wSum;
    const out = { ...points[i], x: mix('x'), y: mix('y') };
    if (points[i].accuracy !== undefined) out.accuracy = mix('accuracy');
    return out;
  });
}

// 方案对照：各算一次轨迹误差与点数，按这两项排序选一个。
// 误差为输出点到原始点的平均距离，点数越少越省存储/流量。
export function evaluate(original, output) {
  if (!output.length) return { points: 0, error: Infinity };
  const total = output.reduce((sum, q) => sum + nearestDistance(q, original), 0);
  return { points: output.length, error: total / output.length };
}

// 选方案：误差优先（轨迹画歪了省点没意义），误差相近（20% 内）再取点数少的。
export function chooseMethod(original, candidates) {
  const scored = candidates.map((c) => ({ name: c.name, metrics: evaluate(original, c.points) }));
  scored.sort((a, b) => {
    if (b.metrics.error === Infinity) return -1;
    if (a.metrics.error === Infinity) return 1;
    const close = Math.abs(a.metrics.error - b.metrics.error) <= 0.2 * Math.max(a.metrics.error, b.metrics.error);
    if (close) return a.metrics.points - b.metrics.points;
    return a.metrics.error - b.metrics.error;
  });
  return { best: scored[0].name, scored };
}

// 整条轨迹处理：先精度过滤（宁可断线）、再速度过滤、最后按精度抽稀。
// 纯函数、无随机、无外部状态：同一段原始轨迹重放两次给出同样的输出轨迹。
export function processTrack(points, { maxAcceptableError, maxSpeed, minDist = simplifyThreshold(points) } = {}) {
  if (!(maxAcceptableError > 0)) throw new Error('maxAcceptableError 必须为正数');
  if (!(maxSpeed > 0)) throw new Error('maxSpeed 必须为正数');
  const acc = filterByAccuracy(points, maxAcceptableError);
  const spd = filterBySpeed(acc.kept, maxSpeed);
  const out = decimate(spd.kept, minDist);
  return {
    points: out,
    droppedAccuracy: acc.dropped,
    speedAnomalies: spd.anomalies,
    threshold: minDist,
  };
}

// 坐标系判定：抖动是随机的、偏移是系统性的。
// 拿观测点与已知坐标系的参考点逐点配对，中位偏移不到 10m 视为同一坐标系；
// 偏移到百米量级且方向一致，就是两套坐标系混用（如设备 GCJ-02、地图 WGS-84），
// 表现为整条轨迹偏向一侧，而不是左右抖动。
export function detectCrs(points, refs) {
  const n = Math.min(points.length, refs.length);
  if (!n) return { same: true, medianOffset: 0 };
  const offsets = [];
  let dxSum = 0;
  let dySum = 0;
  for (let i = 0; i < n; i++) {
    const d = pointDistance(points[i], refs[i]);
    offsets.push(d);
    dxSum += points[i].x - refs[i].x;
    dySum += points[i].y - refs[i].y;
  }
  offsets.sort((a, b) => a - b);
  const mid = offsets.length >> 1;
  const medianOffset = offsets.length % 2 ? offsets[mid] : (offsets[mid - 1] + offsets[mid]) / 2;
  return {
    same: medianOffset <= 10,
    medianOffset,
    systematic: medianOffset > 10,
    meanOffsetVector: { x: dxSum / n, y: dySum / n },
  };
}

// 坐标系转换：same=false 时把观测点统一到参考坐标系（默认目标 WGS-84）。
// fromGCJ 走标准 GCJ-02 反算；平面坐标只给判定、不做平面纠偏。
export function unifyCrs(points, fromGCJ = true) {
  return points.map((p) => {
    if (p.lon === undefined || p.lat === undefined) return { ...p };
    const [dLon, dLat] = gcjDelta(p.lon, p.lat);
    return fromGCJ ? { ...p, lon: p.lon - dLon, lat: p.lat - dLat } : { ...p, lon: p.lon + dLon, lat: p.lat + dLat };
  });
}

// 两点距离：经纬度走 haversine（米），平面坐标走欧氏距离（与坐标同单位）。
export function pointDistance(a, b) {
  if (a.lon !== undefined && a.lat !== undefined) return haversine(a.lat, a.lon, b.lat, b.lon);
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function nearestDistance(q, points) {
  let best = Infinity;
  for (const p of points) best = Math.min(best, pointDistance(q, p));
  return best;
}

const EARTH_R = 6378245;

function haversine(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.sqrt(s));
}
