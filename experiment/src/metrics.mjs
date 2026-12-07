
// 留存指标与两比例检验：点估计、百分点差、相对降幅、置信区间、显著性
//
// 报表口径约定：内部一律用 0..1 的比率；对外的“百分点”(pp) 是比率差 ×100，
// “相对降幅”是 (实验组率 - 对照组率) / 对照组率，用百分数表示时再 ×100。
// 故事里的 -1.2（百分点）与 -13（相对降幅百分数）就是这两个量。

export function rate(retained, users) {
  if (!(users > 0)) throw new RangeError('样本数必须为正数')
  return retained / users
}

// 百分点差：B - A。负数表示实验组留存更低
export function gapPp(treatmentRate, controlRate) {
  return (treatmentRate - controlRate) * 100
}

// 相对变化（小数）：(B - A) / A；对照组留存为 0 时不可定义
export function relativeChange(treatmentRate, controlRate) {
  if (!(controlRate > 0)) throw new RangeError('对照组留存必须为正才能算相对降幅')
  return (treatmentRate - controlRate) / controlRate
}

// 相对降幅的百分数口径：宽屏 0、窄屏 -13 就是这个值
export function relativeChangePercent(treatmentRate, controlRate) {
  return relativeChange(treatmentRate, controlRate) * 100
}

// 误差函数（Abramowitz & Stegun 7.1.26 近似，最大误差约 1.5e-7），用于把 z 换成双侧 p 值
export function erf(x) {
  if (x === 0) return 0
  const sign = x < 0 ? -1 : 1
  const ax = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * ax)
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax)
  return sign * y
}

export function normalTwoSidedP(z) {
  return 1 - erf(Math.abs(z) / Math.sqrt(2))
}

// 标准正态 CDF：Φ(z) = 0.5 * (1 + erf(z / √2))
export function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.sqrt(2)))
}

// 逆正态 CDF（分位数）：二分求 z，erf 近似足够精确，且不依赖容易抄错的有理逼近
export function normalQuantile(p) {
  const target = Math.min(0.999999999, Math.max(1e-9, p))
  let lo = -10
  let hi = 10
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (normalCdf(mid) < target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

// 双侧置信区间的临界值 z：confidence=0.95 -> Φ(z)=0.975 -> 1.959964
export function normalCriticalValue(confidence = 0.95) {
  return normalQuantile(1 - (1 - confidence) / 2)
}

// 两组次日留存对比。A=对照组（control），B=实验组（treatment）。
// 返回点估计、百分点差、相对降幅、标准误、z、p、置信区间与判定。
export function compareRetention(control, treatment, { confidence = 0.95 } = {}) {
  const aRate = rate(control.retained, control.users)
  const bRate = rate(treatment.retained, treatment.users)
  const diff = bRate - aRate // B - A（小数）
  // 差值置信区间用非合并标准误
  const seDiff = Math.sqrt((aRate * (1 - aRate)) / control.users + (bRate * (1 - bRate)) / treatment.users)
  // 显著性检验用合并标准误（H0: 两率相等）
  const pooled = (control.retained + treatment.retained) / (control.users + treatment.users)
  const sePooled = Math.sqrt(pooled * (1 - pooled) * (1 / control.users + 1 / treatment.users))
  const z = sePooled > 0 ? diff / sePooled : 0
  const pValue = normalTwoSidedP(z)
  const crit = normalCriticalValue(confidence)
  const margin = crit * seDiff
  const gapPpValue = diff * 100
  const ciLowPp = (diff - margin) * 100
  const ciHighPp = (diff + margin) * 100
  const significant = pValue < 1 - confidence || (ciLowPp > 0 || ciHighPp < 0)
  return {
    controlRate: aRate,
    treatmentRate: bRate,
    controlRatePct: aRate * 100,
    treatmentRatePct: bRate * 100,
    gapPp: gapPpValue,
    relativePct: relativeChangePercent(bRate, aRate),
    se: seDiff,
    sePp: seDiff * 100,
    z,
    pValue,
    confidence,
    ciLowPp,
    ciHighPp,
    significant,
    // 区间是否跨过 0：跨 0 就是噪声范围内
    crossesZero: ciLowPp <= 0 && ciHighPp >= 0,
  }
}

// 结论判定：差异是否落在样本量支撑的噪声范围里
export function verdict(comparison) {
  if (comparison.crossesZero || !comparison.significant) {
    return { label: 'noise', text: `差异 ${comparison.gapPp.toFixed(2)}pp，95% 区间 [${comparison.ciLowPp.toFixed(2)}, ${comparison.ciHighPp.toFixed(2)}] 跨过 0，落在噪声范围` }
  }
  return { label: 'significant', text: `差异 ${comparison.gapPp.toFixed(2)}pp，95% 区间 [${comparison.ciLowPp.toFixed(2)}, ${comparison.ciHighPp.toFixed(2)}] 不含 0，统计显著` }
}
