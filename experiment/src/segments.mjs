
// 按机型屏幕宽度拆段：把总留存差拆成宽屏/窄屏两个贡献
//
// 故事里的拆法：总差 -1.2pp 不是“新布局对所有机型都有害”，而是全部集中在
// 屏幕宽度 < 360 的窄屏段。宽屏两组持平（差 0、相对降幅 0）；窄屏绝对差
// -3.9pp、相对降幅 -13%，按人数加权后对总差的贡献正好是 -1.2pp。

import { rate, gapPp, relativeChangePercent } from './metrics.mjs'

export const NARROW_WIDTH_THRESHOLD = 360 // 屏幕宽度 px/dp：小于 360 算窄屏

export function widthSegment(screenWidth, { threshold = NARROW_WIDTH_THRESHOLD } = {}) {
  if (!(screenWidth > 0)) return 'unknown'
  return screenWidth < threshold ? 'narrow' : 'wide'
}

// 单行段数据：某一段里 A/B 两组的设备（或人）数与次日留存数
// row = { segment, screenWidth?, cellWidth?, aUsers, aRetained, bUsers, bRetained }
export function analyzeSegment(row) {
  const aRate = rate(row.aRetained, row.aUsers)
  const bRate = rate(row.bRetained, row.bUsers)
  const gap = gapPp(bRate, aRate)
  const relative = aRate > 0 ? relativeChangePercent(bRate, aRate) : null
  return {
    segment: row.segment ?? widthSegment(row.screenWidth),
    screenWidth: row.screenWidth ?? null,
    cellWidth: row.cellWidth ?? null,
    aUsers: row.aUsers,
    bUsers: row.bUsers,
    aRetained: row.aRetained,
    bRetained: row.bRetained,
    aRate,
    bRate,
    aRatePct: aRate * 100,
    bRatePct: bRate * 100,
    gapPp: gap, // B - A，百分点
    relativeDeclinePct: relative, // (B-A)/A*100，宽屏 0 / 窄屏 -13
  }
}

// 段内权重用各自对照组/实验组的人数占比；默认两组段分布一致时权重相同
function weights(rows) {
  const aTotal = rows.reduce((s, r) => s + r.aUsers, 0)
  const bTotal = rows.reduce((s, r) => s + r.bUsers, 0)
  return rows.map((r) => ({
    aWeight: aTotal > 0 ? r.aUsers / aTotal : 0,
    bWeight: bTotal > 0 ? r.bUsers / bTotal : 0,
  }))
}

// 把总差精确拆成“段内差异贡献”和“组间结构（段占比）差异贡献”。
// 平衡实验（A/B 段占比相同）下结构项为 0，总差 = Σ 段权重 × 段差。
export function decomposeGap(rows) {
  const segments = rows.map(analyzeSegment)
  const ws = weights(rows)
  let withinPp = 0
  let mixPp = 0
  const contributions = segments.map((seg, i) => {
    const wBar = (ws[i].aWeight + ws[i].bWeight) / 2
    // 段内贡献：平均权重 × 段差
    const within = wBar * seg.gapPp
    // 结构贡献：两组段占比不同时，用两段平均留存率加权
    const mix = (ws[i].bWeight - ws[i].aWeight) * ((seg.aRate * 100 + seg.bRate * 100) / 2)
    withinPp += within
    mixPp += mix
    return {
      segment: seg.segment,
      aWeight: ws[i].aWeight,
      bWeight: ws[i].bWeight,
      weight: wBar,
      gapPp: seg.gapPp,
      relativeDeclinePct: seg.relativeDeclinePct,
      contributionPp: within,
      mixContributionPp: mix,
    }
  })
  const aTotal = rows.reduce((s, r) => s + r.aRetained, 0) / rows.reduce((s, r) => s + r.aUsers, 0)
  const bTotal = rows.reduce((s, r) => s + r.bRetained, 0) / rows.reduce((s, r) => s + r.bUsers, 0)
  const overallGapPp = (bTotal - aTotal) * 100
  return {
    overallGapPp,
    withinContributionPp: withinPp,
    mixContributionPp: mixPp,
    // 恒等式校验：总差 = 段内 + 结构（浮点误差内）
    reconciledGapPp: withinPp + mixPp,
    maxReconcileErrorPp: Math.abs(overallGapPp - (withinPp + mixPp)),
    contributions,
    segments,
  }
}

// 只取故事关心的两个数：每个段的“相对降幅”（宽屏 0、窄屏 -13）
export function relativeDeclineBySegment(rows) {
  const out = {}
  for (const seg of rows.map(analyzeSegment)) {
    out[seg.segment] = seg.relativeDeclinePct
  }
  return out
}

// 机型明细 → 段聚合。机型行形如 { model, screenWidth, cellWidth, aUsers, aRetained, bUsers, bRetained }
export function aggregateByWidthSegment(modelRows, { threshold = NARROW_WIDTH_THRESHOLD } = {}) {
  const acc = new Map()
  for (const m of modelRows) {
    const seg = widthSegment(m.screenWidth, { threshold })
    if (!acc.has(seg)) {
      acc.set(seg, { segment: seg, screenWidth: null, aUsers: 0, aRetained: 0, bUsers: 0, bRetained: 0, cellWidths: [] })
    }
    const g = acc.get(seg)
    g.aUsers += m.aUsers ?? 0
    g.aRetained += m.aRetained ?? 0
    g.bUsers += m.bUsers ?? 0
    g.bRetained += m.bRetained ?? 0
    if (m.cellWidth != null) g.cellWidths.push(m.cellWidth)
  }
  return [...acc.values()].map((g) => ({
    segment: g.segment,
    aUsers: g.aUsers,
    aRetained: g.aRetained,
    bUsers: g.bUsers,
    bRetained: g.bRetained,
    cellWidthMin: g.cellWidths.length ? Math.min(...g.cellWidths) : null,
    cellWidthMax: g.cellWidths.length ? Math.max(...g.cellWidths) : null,
  }))
}
