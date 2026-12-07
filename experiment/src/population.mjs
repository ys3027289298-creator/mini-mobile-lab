
// 账号-设备世界模型：复现“账号打通占三成、设备样本比人多三成”
//
// 数字是故事给定的，这里用一个确定性的构造把它们同时满足：
//   账号数 20000；打通账号占 30% = 6000 个，每个有手机 + 平板两台设备；
//   其余 14000 个账号只有一台设备；
//   设备总数 = 14000 + 6000*2 = 26000 = 20000 * 1.3。
// 于是“按设备统计的样本量比按人多三成”和“账号打通用户占三成”是同一个结构，
// 不是两个巧合。分流模拟直接调用 hash.mjs 的真实哈希，结果可重放。

import { assignByDevice, assignByAccount } from './hash.mjs'

export const CANONICAL_POPULATION = Object.freeze({
  accountCount: 20000,
  linkedShare: 0.3,
  linkedAccountCount: 6000,
  singleDeviceAccountCount: 14000,
  deviceCount: 26000,
  deviceToAccountRatio: 1.3,
})

// 构造确定性的账号-设备宇宙。前 linkedCount 个账号为打通账号。
export function buildAccountUniverse({ accountCount = 20000, linkedShare = 0.3, linkedDeviceCount = 2 } = {}) {
  const linkedCount = Math.round(accountCount * linkedShare)
  const accounts = []
  let deviceSeq = 0
  for (let i = 0; i < accountCount; i++) {
    const accountId = `acct-${String(i + 1).padStart(6, '0')}`
    const linked = i < linkedCount
    const devices = []
    const nDevices = linked ? linkedDeviceCount : 1
    for (let d = 0; d < nDevices; d++) {
      deviceSeq += 1
      const deviceId = `dev-${String(deviceSeq).padStart(7, '0')}`
      // 打通账号的第一台记为窄屏手机（对应 <360 机型、格宽约 28px），
      // 第二台记为宽屏平板；单设备账号不预设屏宽，段表在 canonical 报表里给。
      let widthClass = 'single'
      if (linked && d === 0) widthClass = 'narrow-phone'
      else if (linked && d === 1) widthClass = 'wide-tablet'
      devices.push({ deviceId, widthClass })
    }
    accounts.push({ accountId, linked, devices })
  }
  return { accounts, accountCount, linkedCount, linkedShare, deviceCount: deviceSeq }
}

function emptyCounts() {
  return { A: 0, B: 0 }
}

// 跑一种分流策略，返回分组计数、跨组分裂账号数、一致性指标。
// strategy:
//   'device'  每台设备独立按 deviceId 哈希（复盘里的旧做法）
//   'account' 每个账号按 accountId 哈希，名下所有设备继承同组（应采用的做法）
//   'hybrid'  有账号映射的走账号哈希，未映射的设备兜底走设备哈希
// mappingCoverage 只对 hybrid 生效：确定性地让前 coverage 比例的账号有映射。
export function simulateRouting(universe, strategy = 'device', { salt = 'calendar-layout-v1', mappingCoverage = 1 } = {}) {
  const deviceGroupCounts = emptyCounts()
  const accountGroupCounts = emptyCounts()
  let splitAccounts = 0
  let linkedSplitAccounts = 0
  let consistentAccounts = 0
  let mappedAccounts = 0
  let unmappedDevices = 0
  const splitAccountIds = []

  universe.accounts.forEach((acc, i) => {
    const hasMapping = strategy === 'account' || strategy === 'device' || i % 100 < Math.round(mappingCoverage * 100)
    if (strategy === 'account' || (strategy === 'hybrid' && hasMapping)) {
      const g = assignByAccount(acc.accountId, { salt })
      accountGroupCounts[g] += 1
      mappedAccounts += 1
      consistentAccounts += 1
      for (const dev of acc.devices) deviceGroupCounts[g] += 1
      return
    }
    // 设备口径（device 策略，或 hybrid 下无映射的账号）：每台设备各分各的
    const groups = new Set()
    for (const dev of acc.devices) {
      const g = assignByDevice(dev.deviceId, { salt })
      deviceGroupCounts[g] += 1
      groups.add(g)
    }
    if (strategy === 'hybrid') unmappedDevices += acc.devices.length
    if (groups.size > 1) {
      splitAccounts += 1
      if (acc.linked) linkedSplitAccounts += 1
      splitAccountIds.push(acc.accountId)
    } else {
      consistentAccounts += 1
      // 设备口径下账号只有一组时，账号组计数按该组记一次
      const only = [...groups][0]
      accountGroupCounts[only] += 1
    }
  })

  const linkedTotal = universe.linkedCount ?? universe.accounts.filter((a) => a.linked).length
  const accountCount = universe.accountCount ?? universe.accounts.length
  return {
    strategy,
    salt,
    accountCount,
    deviceCount: universe.deviceCount ?? universe.accounts.reduce((s, a) => s + a.devices.length, 0),
    linkedAccountCount: linkedTotal,
    mappingCoverage,
    mappedAccounts,
    unmappedDevices,
    deviceGroupCounts,
    accountGroupCounts,
    splitAccounts,
    linkedSplitAccounts,
    splitAccountIds,
    splitRateAll: accountCount > 0 ? splitAccounts / accountCount : 0,
    linkedSplitRate: linkedTotal > 0 ? linkedSplitAccounts / linkedTotal : 0,
    // 一个账号名下所有设备落在同一组的比例（设备口径下会明显低于 1）
    unitConsistency: accountCount > 0 ? consistentAccounts / accountCount : 1,
    deviceToAccountRatio: accountCount > 0 ? (universe.deviceCount ?? 0) / accountCount : 1,
  }
}

// 同一宇宙跑三种策略，便于成本/准确率对照表直接使用
export function simulateAllStrategies(universe, opts = {}) {
  return {
    device: simulateRouting(universe, 'device', opts),
    account: simulateRouting(universe, 'account', opts),
    hybrid: simulateRouting(universe, 'hybrid', opts),
  }
}
