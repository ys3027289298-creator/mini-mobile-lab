
// 指南针：方位归一、平滑、偏角校正、精度判定
export function normalize(deg) {
  const d = Number(deg) % 360;
  return d < 0 ? d + 360 : d;
}

// 方位名：八个方向，边界要对齐（22.5 度分界）
export function bearing(deg) {
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const d = normalize(deg);
  return names[Math.round(d / 45) % 8];
}

// 两角之差走最短路，落在 (-180, 180]
export function signedDelta(a, b) {
  let d = normalize(a) - normalize(b);
  if (d > 180) d -= 360;
  else if (d <= -180) d += 360;
  return d;
}

// 偏差 = 实际方向 - 读到的方向；正数表示读小了
export function headingError(actual, read) {
  return signedDelta(actual, read);
}

// 平滑：磁力计抖动大，要用低通滤波，但不能太慢否则转向滞后
export function smooth(prev, next, { alpha = 0.2 } = {}) {
  // 跨 0 度要走近路，直接插值会在 359 和 1 之间绕一圈
  return normalize(prev + signedDelta(next, prev) * alpha);
}

// 时间常数决定跟手程度：步行要稳、驾车要灵，两者不能用同一档
export const TAU = { walking: 2000, driving: 300 };

// 一阶低通的离散化：采样间隔越大，一步走得越多
export function alphaForTau(tauMs, dtMs) {
  if (!(tauMs > 0) || !(dtMs > 0)) return -1;
  return 1 - Math.exp(-dtMs / tauMs);
}

// 按场景平滑；驾车的时间常数小，转向跟得更快
export function smoothHeading(prev, next, { mode = 'walking', dtMs = 20, tauMs } = {}) {
  const tau = tauMs ?? TAU[mode] ?? TAU.walking;
  const alpha = alphaForTau(tau, dtMs);
  return smooth(prev, next, { alpha: alpha < 0 ? 1 : alpha });
}

// 偏角表：地磁模型按经纬度网格给偏角，步长由模型精度定；
// 偏角还会随时间漂移，节点上带每年变化量，查表时按年份外推。
export function createDeclinationTable({ stepDeg = 1, epoch = 2025, nodes = [] } = {}) {
  const step = stepDeg > 0 ? stepDeg : 1;
  const grid = new Map();
  for (const n of nodes) {
    grid.set(`${Math.round(n.lat / step)}|${Math.round(n.lng / step)}`, n);
  }
  return {
    stepDeg: step,
    epoch,
    lookup(lat, lng, year = epoch) {
      const fy = lat / step, fx = lng / step;
      const i0 = Math.floor(fy), j0 = Math.floor(fx);
      const ty = fy - i0, tx = fx - j0;
      // 双线性：正好落在节点上时，其余三个角权重为 0
      const corners = [
        [i0, j0, (1 - ty) * (1 - tx)],
        [i0 + 1, j0, ty * (1 - tx)],
        [i0, j0 + 1, (1 - ty) * tx],
        [i0 + 1, j0 + 1, ty * tx],
      ];
      let wSum = 0, deg = 0, drift = 0;
      for (const [i, j, w] of corners) {
        if (w <= 0) continue;
        const n = grid.get(`${i}|${j}`);
        if (!n) continue;
        wSum += w;
        deg += w * n.deg;
        drift += w * (n.driftPerYear ?? 0);
      }
      // 表外没有数据就明确拒绝，不能默默按 0 度校正
      if (!wSum) return { available: false, reason: 'no_coverage', lat, lng };
      const value = deg / wSum + (drift / wSum) * (year - epoch);
      return {
        available: true,
        deg: signedDelta(value, 0),
        driftPerYear: drift / wSum,
        year,
        source: year === epoch ? 'table' : 'drift',
      };
    },
  };
}

// 真北 = 磁北 + 当地磁偏角。偏角必须按当前位置查表，不能用一个固定值。
export function declination(magnetic, declinationDeg) {
  return normalize(magnetic + declinationDeg);
}

// 查表后校正；没有覆盖的位置宁可报错，也不返回一个假方向
export function correctHeading(magnetic, table, lat, lng, { year } = {}) {
  const d = table.lookup(lat, lng, year);
  if (!d.available) return { ok: false, reason: 'no_coverage' };
  return { ok: true, heading: declination(magnetic, d.deg), declination: d.deg };
}

// 八字校准：绕水平面转一圈，min/max 的中点给出硬铁偏移，半径差给出软铁比例。
// 纯函数：同一段数据重放两次，参数和算出的方向都一致。
export function calibrate(samples, { minSamples = 8 } = {}) {
  if (!Array.isArray(samples) || samples.length < minSamples) return null;
  const axes = ['x', 'y'];
  const offset = {}, radius = {};
  for (const a of axes) {
    let min = Infinity, max = -Infinity;
    for (const s of samples) {
      const v = Number(s[a]);
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    // 某个轴几乎没动，说明八字没画全，不能拿这一次数据校准
    if (!(max > min)) return null;
    offset[a] = (min + max) / 2;
    radius[a] = (max - min) / 2;
  }
  const mean = (radius.x + radius.y) / 2;
  return { offset, scale: { x: mean / radius.x, y: mean / radius.y } };
}

export function applyCalibration(sample, cal) {
  if (!cal) return { ...sample };
  return {
    ...sample,
    x: (sample.x - cal.offset.x) * cal.scale.x,
    y: (sample.y - cal.offset.y) * cal.scale.y,
  };
}

// 磁北方向：机体系 x 朝前、y 朝右，方位角从北顺时针
export function magneticHeading(sample, cal = null) {
  const s = applyCalibration(sample, cal);
  return normalize((Math.atan2(s.y, s.x) * 180) / Math.PI);
}

// 校准触发看读数方差：周围有铁磁物体时，磁场大小的波动会明显变大
export function fieldVariance(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return 0;
  const mags = samples.map((s) =>
    typeof s === 'number' ? s : Math.hypot(s.x ?? 0, s.y ?? 0, s.z ?? 0)
  );
  const mean = mags.reduce((a, b) => a + b, 0) / mags.length;
  return mags.reduce((a, b) => a + (b - mean) ** 2, 0) / mags.length;
}

// 校准不是启动时做一次就够：磁环境会变，要按当前读数和精度持续判定
export function shouldCalibrate({ samples, accuracy: level = 3, threshold = 4 } = {}) {
  const reasons = [];
  if (samples && fieldVariance(samples) > threshold) reasons.push('variance');
  if (level <= 1) reasons.push('interference');
  return { needed: reasons.length > 0, reasons, prompt: 'figure_eight' };
}

// 静止判定：加速度长时间几乎不变，说明设备没动
export function isStatic(samples, { epsilon = 0.1, minMs = 500 } = {}) {
  if (!Array.isArray(samples) || samples.length < 2) return false;
  const span = Number(samples[samples.length - 1].t) - Number(samples[0].t);
  if (!(span >= minMs)) return false;
  for (const axis of ['x', 'y', 'z']) {
    const vals = samples.map((s) => Number(s[axis] ?? 0));
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    if (Math.max(...vals.map((v) => Math.abs(v - mean))) > epsilon) return false;
  }
  return true;
}

// 静止时保持上一次方向，不跟着噪声转；运动时按场景时间常数平滑
export function updateHeading(prev, measured, { still = false, mode = 'walking', dtMs = 20, tauMs } = {}) {
  if (prev === null || prev === undefined) return normalize(measured);
  if (still) return normalize(prev);
  return smoothHeading(prev, measured, { mode, dtMs, tauMs });
}

// 精度：没有磁力计或受干扰时要提示，不能给一个假的方向
export function accuracy(level) {
  if (level >= 3) return { ok: true };
  if (level === 2) return { ok: true, warn: 'weak' };
  return { ok: false, reason: level <= 0 ? 'unavailable' : 'unreliable' };
}
