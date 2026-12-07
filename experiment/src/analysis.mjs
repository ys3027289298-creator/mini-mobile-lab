
// 端到端复盘分析：把题目里的三条线一次跑通
//   1. 设备报表头条 -1.2pp -> 按屏宽拆段 -> 差异全在 <360 窄屏（相对降幅 0 / -13）
//   2. 设备口径的样本/置信区间问题 -> 按账号重算 -0.3pp，落在噪声里
//   3. 窄屏渲染判据（ratio<1 转圆点）与两种分流口径的成本/准确率对照
// 纯计算、无随机、无时间戳：同一份 canonical 数据重放任意次结果完全一致。

import { decideCellRender } from '../../calendar/src/cell-render.mjs'
import { compareRetention, verdict } from './metrics.mjs'
import { decomposeGap, relativeDeclineBySegment, aggregateByWidthSegment } from './segments.mjs'
import { buildAccountUniverse, simulateAllStrategies } from './population.mjs'
import { compareRouting, ciWidthRatio } from './routing.mjs'
import {
  STORY_NUMBERS,
  DEVICE_MODELS,
  SEGMENT_ROWS,
  DEVICE_REPORT,
  ACCOUNT_REPORT,
  CELL_WIDTH_CASES,
  RENDER_METRICS,
  CONCLUSION_COPY,
} from './canonical.mjs'

// 跑完整分析，返回可 JSON 序列化的报告对象
export function runExperimentAnalysis({ routingSalt = 'calendar-layout-v1' } = {}) {
  // ---- 第一条线：设备报表 + 屏宽拆段 ----
  const deviceComparison = compareRetention(DEVICE_REPORT.control, DEVICE_REPORT.treatment)
  const modelAggregated = aggregateByWidthSegment(DEVICE_MODELS)
  const decomposition = decomposeGap(SEGMENT_ROWS)
  const relativeBySegment = relativeDeclineBySegment(SEGMENT_ROWS)
  const deviceVerdict = verdict(deviceComparison)

  // 校验机型明细聚合与段表一致（ canonical 数据自洽 ）
  const aggregateCheck = modelAggregated.map((g) => ({
    segment: g.segment,
    aUsersMatch: g.aUsers === SEGMENT_ROWS.find((r) => r.segment === g.segment).aUsers,
    aRetainedMatch: g.aRetained === SEGMENT_ROWS.find((r) => r.segment === g.segment).aRetained,
    bUsersMatch: g.bUsers === SEGMENT_ROWS.find((r) => r.segment === g.segment).bUsers,
    bRetainedMatch: g.bRetained === SEGMENT_ROWS.find((r) => r.segment === g.segment).bRetained,
  }))

  // ---- 第二条线：按人（账号）重算 ----
  const personComparison = compareRetention(ACCOUNT_REPORT.control, ACCOUNT_REPORT.treatment)
  const personVerdict = verdict(personComparison)
  const ciRatio = ciWidthRatio({ deviceUsersPerGroup: DEVICE_REPORT.control.users, accountUsersPerGroup: ACCOUNT_REPORT.control.users })

  // ---- 第三条线：账号/设备分流模拟 + 成本准确率对照 ----
  const universe = buildAccountUniverse({
    accountCount: STORY_NUMBERS.accountUniverseCount ?? 20000,
    linkedShare: STORY_NUMBERS.linkedAccountShare,
  })
  const sims = simulateAllStrategies(universe, { salt: routingSalt })
  const routing = compareRouting(sims, { costOptions: { accountLookupMs: 2 } })

  // ---- 渲染判据在 canonical 格宽上的结果 ----
  const cellDecisions = CELL_WIDTH_CASES.map((width) => {
    const d = decideCellRender(width, RENDER_METRICS)
    return { cellWidth: width, mode: d.mode, ratio: Number(d.ratio.toFixed(4)), maxCjkChars: d.maxCjkChars, reason: d.reason }
  })
  const modelCellDecisions = DEVICE_MODELS.map((m) => {
    const d = decideCellRender(m.cellWidth, RENDER_METRICS)
    return { model: m.model, screenWidth: m.screenWidth, cellWidth: m.cellWidth, segment: m.segment, mode: d.mode, ratio: Number(d.ratio.toFixed(4)) }
  })
  const narrowAllDots = modelCellDecisions.filter((m) => m.segment === 'narrow').every((m) => m.mode === 'dot')
  const wideAllBars = modelCellDecisions.filter((m) => m.segment === 'wide').every((m) => m.mode === 'bar')

  // ---- 结论 ----
  const conclusion = buildConclusion({
    deviceComparison,
    decomposition,
    relativeBySegment,
    personComparison,
    routing,
    ciRatio,
    narrowAllDots,
    wideAllBars,
  })

  return {
    storyNumbers: STORY_NUMBERS,
    deviceReport: {
      basis: DEVICE_REPORT.basis,
      control: DEVICE_REPORT.control,
      treatment: DEVICE_REPORT.treatment,
      comparison: roundComparison(deviceComparison),
      verdict: deviceVerdict,
    },
    segmentAnalysis: {
      threshold: STORY_NUMBERS.narrowWidthThreshold,
      modelRows: DEVICE_MODELS,
      aggregatedFromModels: modelAggregated,
      aggregateCheck,
      decomposition: sanitizeDecomposition(decomposition),
      relativeDeclinePct: Object.fromEntries(
        Object.entries(relativeBySegment).map(([k, v]) => [k, v == null ? null : round(v, 4)]),
      ),
    },
    personRecompute: {
      basis: ACCOUNT_REPORT.basis,
      control: ACCOUNT_REPORT.control,
      treatment: ACCOUNT_REPORT.treatment,
      comparison: roundComparison(personComparison),
      verdict: personVerdict,
      ciWidthRatioDeviceOverPerson: ciRatio, // <1：设备口径区间更窄
    },
    routingAnalysis: {
      universe: {
        accountCount: universe.accountCount,
        deviceCount: universe.deviceCount,
        linkedAccountCount: universe.linkedCount,
        linkedShare: universe.linkedShare,
        deviceToAccountRatio: universe.deviceCount / universe.accountCount,
      },
      simulations: {
        device: simSummary(sims.device),
        account: simSummary(sims.account),
        hybrid: simSummary(sims.hybrid),
      },
      comparison: routing,
    },
    renderDecision: {
      metrics: RENDER_METRICS,
      minBarWidth: decideCellRender(28, RENDER_METRICS).minBarWidth,
      cellSweep: cellDecisions,
      modelCells: modelCellDecisions,
      narrowAllDots,
      wideAllBars,
    },
    conclusion,
  }
}

function roundComparison(c) {
  return {
    controlRatePct: round(c.controlRatePct, 4),
    treatmentRatePct: round(c.treatmentRatePct, 4),
    gapPp: round(c.gapPp, 6),
    relativePct: round(c.relativePct, 4),
    sePp: round(c.sePp, 4),
    z: round(c.z, 4),
    pValue: round(c.pValue, 6),
    ciLowPp: round(c.ciLowPp, 4),
    ciHighPp: round(c.ciHighPp, 4),
    significant: c.significant,
    crossesZero: c.crossesZero,
  }
}

function sanitizeDecomposition(d) {
  return {
    overallGapPp: round(d.overallGapPp, 6),
    withinContributionPp: round(d.withinContributionPp, 6),
    mixContributionPp: round(d.mixContributionPp, 6),
    reconciledGapPp: round(d.reconciledGapPp, 6),
    maxReconcileErrorPp: d.maxReconcileErrorPp,
    contributions: d.contributions.map((c) => ({
      segment: c.segment,
      aWeight: round(c.aWeight, 6),
      bWeight: round(c.bWeight, 6),
      weight: round(c.weight, 6),
      gapPp: round(c.gapPp, 6),
      relativeDeclinePct: c.relativeDeclinePct == null ? null : round(c.relativeDeclinePct, 4),
      contributionPp: round(c.contributionPp, 6),
    })),
  }
}

function simSummary(sim) {
  return {
    strategy: sim.strategy,
    deviceGroupCounts: sim.deviceGroupCounts,
    accountGroupCounts: sim.accountGroupCounts,
    splitAccounts: sim.splitAccounts,
    linkedSplitAccounts: sim.linkedSplitAccounts,
    splitRateAll: round(sim.splitRateAll, 6),
    linkedSplitRate: round(sim.linkedSplitRate, 6),
    unitConsistency: round(sim.unitConsistency, 6),
    deviceToAccountRatio: round(sim.deviceToAccountRatio, 6),
    mappedAccounts: sim.mappedAccounts,
    unmappedDevices: sim.unmappedDevices,
  }
}

function buildConclusion({ deviceComparison, decomposition, relativeBySegment, personComparison, routing, ciRatio, narrowAllDots, wideAllBars }) {
  const narrowContrib = decomposition.contributions.find((c) => c.segment === 'narrow')
  const wideContrib = decomposition.contributions.find((c) => c.segment === 'wide')
  const checks = {
    headlineMatchesStory: Math.abs(deviceComparison.gapPp - STORY_NUMBERS.overallGapPpDevice) < 1e-9,
    wideRelativeZero: Math.abs(relativeBySegment.wide - STORY_NUMBERS.relativeDeclinePct.wide) < 1e-9,
    narrowRelativeMinus13: Math.abs(relativeBySegment.narrow - STORY_NUMBERS.relativeDeclinePct.narrow) < 1e-9,
    decompositionReconciles: decomposition.maxReconcileErrorPp < 1e-9,
    narrowContributionIsHeadline: Math.abs(narrowContrib.contributionPp - STORY_NUMBERS.overallGapPpDevice) < 1e-9,
    personGapMatchesStory: Math.abs(personComparison.gapPp - STORY_NUMBERS.personGapPp) < 1e-9,
    personIsNoise: personComparison.crossesZero && !personComparison.significant,
    deviceLooksSignificant: deviceComparison.significant,
    narrowCellsAllDots: narrowAllDots,
    wideCellsAllBars: wideAllBars,
    routingGateFailsForDevice: routing.gate.mustRedoExperiment === true,
    ciNarrowingMatchesInflation: ciRatio != null && Math.abs(ciRatio - Math.sqrt(1 / 1.3)) < 1e-9,
  }
  return {
    ...CONCLUSION_COPY,
    checks,
    allChecksPass: Object.values(checks).every(Boolean),
    decision: {
      rollbackLayout: false, // 不能把账算在布局上
      fixCalendarNarrowRender: true,
      switchBucketingToAccount: true,
      rerunExperimentOnAccountBasis: routing.gate.mustRedoExperiment,
      routingChoice: routing.recommended.choice,
    },
  }
}

function round(x, digits = 4) {
  const f = 10 ** digits
  return Math.round(x * f) / f
}

// 控制台中文报告（bench 脚本用）
export function formatReport(r) {
  const L = []
  const line = (s = '') => L.push(s)
  line('========== 日历新布局 A/B 复盘（canonical 重放） ==========')
  line()
  line(`[1] 设备报表头条（旧口径）：B−A 次日留存差 ${r.deviceReport.comparison.gapPp}pp（题目：-1.2）`)
  line(`    A=${r.deviceReport.comparison.controlRatePct}%  B=${r.deviceReport.comparison.treatmentRatePct}%  z=${r.deviceReport.comparison.z}  p=${r.deviceReport.comparison.pValue}  95%CI=[${r.deviceReport.comparison.ciLowPp}, ${r.deviceReport.comparison.ciHighPp}] -> ${r.deviceReport.verdict.label}`)
  line()
  line('[2] 按屏幕宽度拆段（阈值 <360）：')
  for (const c of r.segmentAnalysis.decomposition.contributions) {
    line(
      `    ${c.segment.padEnd(7)} 权重=${c.weight.toFixed(4)} 段差=${c.gapPp.toFixed(2)}pp 相对降幅=${c.relativeDeclinePct}% 对总差贡献=${c.contributionPp.toFixed(2)}pp`,
    )
  }
  line(`    相对降幅对照题目：wide=${r.segmentAnalysis.relativeDeclinePct.wide}（题：0） narrow=${r.segmentAnalysis.relativeDeclinePct.narrow}（题：-13）`)
  line(`    拆回总差：${r.segmentAnalysis.decomposition.reconciledGapPp}pp（恒等式误差 ${r.segmentAnalysis.decomposition.maxReconcileErrorPp.toExponential(1)}）`)
  line(`    机型格宽判定：窄屏机型全部转圆点=${r.renderDecision.narrowAllDots}；宽屏全部保留事件条=${r.renderDecision.wideAllBars}`)
  for (const m of r.renderDecision.modelCells) {
    line(`      ${m.model.padEnd(16)} 屏宽=${String(m.screenWidth).padStart(3)} 格宽=${String(m.cellWidth).padStart(2)} ratio=${m.ratio} -> ${m.mode}`)
  }
  line()
  line(`[3] 按账号重算：B−A=${r.personRecompute.comparison.gapPp}pp（题：-0.3） z=${r.personRecompute.comparison.z} p=${r.personRecompute.comparison.pValue} 95%CI=[${r.personRecompute.comparison.ciLowPp}, ${r.personRecompute.comparison.ciHighPp}] -> ${r.personRecompute.verdict.label}`)
  line(`    设备/人口径区间宽度比=${r.personRecompute.ciWidthRatioDeviceOverPerson.toFixed(4)}（=sqrt(1/1.3)=${Math.sqrt(1 / 1.3).toFixed(4)}，设备 CI 被样本膨胀算窄）`)
  line()
  line('[4] 分流口径成本/准确率：')
  line(`    账号宇宙：${r.routingAnalysis.universe.accountCount} 账号 / ${r.routingAnalysis.universe.deviceCount} 设备 / 打通 ${r.routingAnalysis.universe.linkedAccountCount}（${(r.routingAnalysis.universe.linkedShare * 100).toFixed(0)}%），设备/账号=${r.routingAnalysis.universe.deviceToAccountRatio}`)
  for (const row of r.routingAnalysis.comparison.rows) {
    line(
      `    ${row.id.padEnd(7)} 额外账号查询=${String(row.extraAccountQueries).padStart(6)} 单位一致性=${(row.assignmentConsistency * 100).toFixed(1)}% 跨组分裂=${(row.splitLeakRate * 100).toFixed(1)}% 准确率分=${(row.accuracyScore * 100).toFixed(1)} 成本单位=${row.costUnits}`,
    )
  }
  line(`    设备口径假设闸门：${r.routingAnalysis.comparison.gate.assumptionHolds ? '成立' : '失效 -> 整套结论需按账号重来'}`)
  for (const reason of r.routingAnalysis.comparison.gate.reasons) line(`      - ${reason}`)
  line(`    推荐：${r.routingAnalysis.comparison.recommended.choice}（目标架构 ${r.routingAnalysis.comparison.recommended.targetArchitecture}，迁移路径 ${r.routingAnalysis.comparison.recommended.migrationPath}）`)
  line()
  line('[5] 结论校验：')
  for (const [k, ok] of Object.entries(r.conclusion.checks)) line(`    ${ok ? 'PASS' : 'FAIL'}  ${k}`)
  line(`    allChecksPass = ${r.conclusion.allChecksPass}`)
  line()
  line(`结论：${r.conclusion.headline}`)
  return L.join('\n')
}
