
// 分流方案的成本与准确率对照
//
// 故事要求：按人分流精确但要多一次账号查询；按设备省事但会重复计入。
// 两种做法各算一次成本和准确率，再给选择；第三条路是混合（有账号映射走账号，
// 没有就设备兜底，分析时按账号拼接去重）。
//
// 成本只算可量化的部分：额外的 device->account 查询次数与串行延迟上界；
// 准确率用分流模拟里的单位一致性、跨组分裂率、样本单位保真度表达，不拍脑袋打分。

export const STRATEGY_META = Object.freeze({
  device: {
    id: 'device',
    name: '按设备哈希',
    keyUnit: 'deviceId（非唯一：同一账号多台设备）',
    extraAccountLookup: false,
    summary: '零额外查询、接入最省事；但打通账号的多台设备会被重复计入，还可能被分到不同组。',
  },
  account: {
    id: 'account',
    name: '按账号哈希',
    keyUnit: 'accountId（数据库唯一）',
    extraAccountLookup: true,
    summary: '一个账号永远一组、样本按人不重复；分流时要多一次设备到账号的查询。',
  },
  hybrid: {
    id: 'hybrid',
    name: '账号优先 + 设备兜底',
    keyUnit: '有映射用 accountId，无映射用 deviceId，分析按账号拼接',
    extraAccountLookup: true,
    summary: '覆盖率内享受账号口径，未登录/未打通设备先按设备兜底并在分析侧 stitching。',
  },
})

// 成本模型。accountLookupMs 是单次账号查询的延迟（默认 2ms，缓存命中可更低）。
export function routingCost(strategy, sim, { accountLookupMs = 2, cacheHitRatio = 0 } = {}) {
  const meta = STRATEGY_META[strategy]
  if (!meta) throw new RangeError(`未知分流策略: ${strategy}`)
  // 设备口径不需要账号查询；账号/混合口径下每台设备分流时解析一次账号，
  // 缓存命中率 cacheHitRatio 时只有未命中的设备真正打查询。
  const lookupsNeeded = meta.extraAccountLookup ? sim.deviceCount : 0
  const cacheHits = Math.round(lookupsNeeded * Math.min(1, Math.max(0, cacheHitRatio)))
  const extraQueries = lookupsNeeded - cacheHits
  return {
    strategy,
    extraAccountQueries: extraQueries,
    cacheHits,
    // 串行延迟上界；实际可批量/并行，这里只做同口径比较
    estimatedLookupMsUpperBound: extraQueries * accountLookupMs,
    // 相对成本指数：以一次账号查询为 1 个成本单位
    costUnits: extraQueries,
  }
}

// 准确率画像：全部来自分流模拟的客观指标
export function routingAccuracy(strategy, sim) {
  // 样本单位保真度：分析按什么单位计数。
  // 设备口径把 26000 台设备当 26000 个样本，而独立的人只有 20000；
  // 账号/混合口径分析侧按账号去重，样本单位就是人。
  const sampleUnitFidelity = strategy === 'device' ? sim.accountCount / sim.deviceCount : 1
  const assignmentConsistency = sim.unitConsistency
  // 综合准确率（显式权重，便于评审调整）：分组一致性 60% + 计数单位保真 40%
  const accuracyScore = 0.6 * assignmentConsistency + 0.4 * sampleUnitFidelity
  return {
    strategy,
    accountCount: sim.accountCount,
    mappedAccounts: sim.mappedAccounts,
    unmappedDevices: sim.unmappedDevices,
    assignmentConsistency, // 名下设备同组的账号比例
    splitLeakRate: sim.splitRateAll, // 同一账号跨 A/B 的比例（ contamination ）
    linkedSplitRate: sim.linkedSplitRate, // 打通账号里被拆组的比例
    duplicateInflation: sim.deviceToAccountRatio - 1, // 设备样本相对人数的膨胀（0.30）
    sampleUnitFidelity,
    accuracyScore,
  }
}

// 把三种策略的成本/准确率算成一张对照表
export function compareRouting(sims, { costOptions = {} } = {}) {
  const rows = ['device', 'account', 'hybrid'].map((strategy) => {
    const sim = sims[strategy]
    const cost = routingCost(strategy, sim, costOptions)
    const accuracy = routingAccuracy(strategy, sim)
    return { ...STRATEGY_META[strategy], ...cost, ...accuracy }
  })
  const gate = routingAssumptionGate(sims.device)
  const recommended = recommend(rows, gate)
  return { rows, gate, recommended }
}

// 设备分流的隐含假设：设备标识可以代表一个独立的人。
// 只要打通账号占比不低、出现跨组分裂、或设备数明显多于账号数，假设就失效。
export function routingAssumptionGate(deviceSim, { linkedShare = 0.3, splitTolerance = 0.01, ratioTolerance = 1.05 } = {}) {
  const reasons = []
  let holds = true
  if (linkedShare > 0.01) {
    holds = false
    reasons.push(`账号打通比例 ${(linkedShare * 100).toFixed(0)}% 不为零，同一人可能有多台设备`)
  }
  if (deviceSim.linkedSplitRate > splitTolerance) {
    holds = false
    reasons.push(`设备哈希下 ${(deviceSim.linkedSplitRate * 100).toFixed(1)}% 的打通账号被拆到 A/B 两组`)
  }
  if (deviceSim.deviceToAccountRatio > ratioTolerance) {
    holds = false
    reasons.push(`设备数/账号数 = ${deviceSim.deviceToAccountRatio.toFixed(2)}，按设备计数重复计入约 ${((deviceSim.deviceToAccountRatio - 1) * 100).toFixed(0)}%`)
  }
  if (deviceSim.splitRateAll > splitTolerance) {
    holds = false
    reasons.push(`全部账号中 ${(deviceSim.splitRateAll * 100).toFixed(1)}% 跨组，两组样本不再独立`)
  }
  return {
    assumptionHolds: holds,
    mustRedoExperiment: !holds,
    reasons: holds ? ['设备标识与账号一一对应，设备口径结论可用'] : reasons,
    rule: '分流依据在账号打通之后失效；假设不成立时，整套实验结论按账号口径重算',
  }
}

// 推荐规则：准确率不过关的方案直接排除；在达标方案里选成本低的。
// 账号口径准确率满分但有查询成本；混合口径在映射全覆盖时与账号等价、
// 在覆盖不全时保留兜底，是落地迁移的首选。
export function recommend(rows, gate) {
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  const device = byId.device
  const account = byId.account
  const hybrid = byId.hybrid
  const deviceAccuracyBad = device.accuracyScore < 0.9 || !gate.assumptionHolds
  let choice
  let rationale
  if (deviceAccuracyBad) {
    choice = mappingFull(hybrid) ? 'account' : 'hybrid'
    rationale =
      choice === 'account'
        ? '设备口径的分组一致性与样本单位保真度都不达标（打通账号跨组、样本膨胀 30%），结论必须按账号重算；账号哈希成本是每台设备一次可缓存的查询，换取唯一键和正确置信区间，值得。'
        : '账号映射未全覆盖：优先对已打通账号走账号哈希，未映射设备走设备兜底并在分析侧拼接，避免把未登录用户直接丢掉。'
  } else {
    choice = 'device'
    rationale = '设备与账号一一对应且无跨组时，设备哈希零额外查询，成本最低且准确率达标。'
  }
  return {
    choice,
    targetArchitecture: 'account-hash',
    migrationPath: 'hybrid',
    rationale,
    costAccuracyTradeoff: {
      device: `成本 ${device.costUnits} 查询单位 / 准确率 ${(device.accuracyScore * 100).toFixed(1)}`,
      account: `成本 ${account.costUnits} 查询单位 / 准确率 ${(account.accuracyScore * 100).toFixed(1)}`,
      hybrid: `成本 ${hybrid.costUnits} 查询单位 / 准确率 ${(hybrid.accuracyScore * 100).toFixed(1)}`,
    },
  }
}

function mappingFull(hybridRow) {
  // hybrid 模拟在 coverage=1 时 mappedAccounts == accountCount
  return (hybridRow.mappedAccounts ?? 0) >= (hybridRow.accountCount ?? 1)
}

// 样本单位变化对置信区间宽度的影响：
// 同样的率与方差，标准误 ∝ 1/sqrt(n)。设备口径每组 nDev，人口径每组 nAcct。
export function ciWidthRatio({ deviceUsersPerGroup, accountUsersPerGroup }) {
  if (!(deviceUsersPerGroup > 0) || !(accountUsersPerGroup > 0)) return null
  // 设备口径区间宽 / 人口径区间宽
  return Math.sqrt(accountUsersPerGroup / deviceUsersPerGroup)
}
