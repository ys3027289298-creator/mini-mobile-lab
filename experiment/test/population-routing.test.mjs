
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAccountUniverse, simulateRouting, simulateAllStrategies, CANONICAL_POPULATION } from '../src/population.mjs';
import { routingCost, routingAccuracy, compareRouting, routingAssumptionGate, ciWidthRatio, STRATEGY_META } from '../src/routing.mjs';

test('canonical 宇宙精确复现三成打通、设备比人多三成', () => {
  const u = buildAccountUniverse();
  assert.equal(u.accountCount, 20000);
  assert.equal(u.linkedCount, 6000);
  assert.equal(u.deviceCount, 26000);
  assert.equal(u.deviceCount / u.accountCount, 1.3);
  assert.equal(CANONICAL_POPULATION.linkedShare, 0.3);
  // 打通账号恰好两台设备，单设备账号一台
  const linked = u.accounts.filter((a) => a.linked);
  const single = u.accounts.filter((a) => !a.linked);
  assert.equal(linked.length, 6000);
  assert.ok(linked.every((a) => a.devices.length === 2));
  assert.ok(single.every((a) => a.devices.length === 1));
});

test('模拟是确定性的：同一宇宙同一策略两次结果一致', () => {
  const u = buildAccountUniverse({ accountCount: 2000, linkedShare: 0.3 });
  const a = simulateRouting(u, 'device', { salt: 's' });
  const b = simulateRouting(u, 'device', { salt: 's' });
  assert.deepEqual(
    { split: a.splitAccounts, linkedSplit: a.linkedSplitAccounts, dg: a.deviceGroupCounts },
    { split: b.splitAccounts, linkedSplit: b.linkedSplitAccounts, dg: b.deviceGroupCounts },
  );
});

test('按账号分流：零跨组、每个账号一组、设备随账号继承', () => {
  const u = buildAccountUniverse({ accountCount: 4000 });
  const sim = simulateRouting(u, 'account', { salt: 'calendar-layout-v1' });
  assert.equal(sim.splitAccounts, 0);
  assert.equal(sim.linkedSplitAccounts, 0);
  assert.equal(sim.splitRateAll, 0);
  assert.equal(sim.unitConsistency, 1);
  // 两组账号大致均衡
  assert.ok(Math.abs(sim.accountGroupCounts.A - sim.accountGroupCounts.B) < 4000 * 0.08);
  // 设备组计数之和 = 设备总数
  assert.equal(sim.deviceGroupCounts.A + sim.deviceGroupCounts.B, u.deviceCount);
});

test('按设备分流：约一半打通账号被拆到两组（独立哈希的理论值 50%）', () => {
  const u = buildAccountUniverse();
  const sim = simulateRouting(u, 'device', { salt: 'calendar-layout-v1' });
  // 实测雪崩哈希下约 49%，给宽区间防实现微调
  assert.ok(sim.linkedSplitRate > 0.40 && sim.linkedSplitRate < 0.60, `linkedSplitRate=${sim.linkedSplitRate}`);
  // 全部账号的跨组比例 ≈ 打通占比 × 分裂率 ≈ 0.3 × 0.5 = 0.15
  assert.ok(sim.splitRateAll > 0.10 && sim.splitRateAll < 0.20, `splitRateAll=${sim.splitRateAll}`);
  assert.ok(sim.splitAccounts > 0);
  assert.equal(sim.unitConsistency + sim.splitRateAll, 1);
});

test('换 salt 会改变分裂集合但不改变结构性比例区间', () => {
  const u = buildAccountUniverse({ accountCount: 4000 });
  const s1 = simulateRouting(u, 'device', { salt: 'salt-a' });
  const s2 = simulateRouting(u, 'device', { salt: 'salt-b' });
  assert.ok(s1.linkedSplitRate > 0.35 && s1.linkedSplitRate < 0.65);
  assert.ok(s2.linkedSplitRate > 0.35 && s2.linkedSplitRate < 0.65);
});

test('混合策略在映射全覆盖时等价账号口径', () => {
  const u = buildAccountUniverse({ accountCount: 3000 });
  const sims = simulateAllStrategies(u, { salt: 'x', mappingCoverage: 1 });
  assert.equal(sims.hybrid.splitAccounts, 0);
  assert.equal(sims.hybrid.mappedAccounts, 3000);
  assert.equal(sims.hybrid.unitConsistency, 1);
});

test('混合策略在映射覆盖不足时，未映射设备走设备兜底', () => {
  const u = buildAccountUniverse({ accountCount: 2000 });
  const sim = simulateRouting(u, 'hybrid', { salt: 'x', mappingCoverage: 0.5 });
  assert.ok(sim.mappedAccounts > 0 && sim.mappedAccounts < 2000);
  assert.ok(sim.unmappedDevices > 0);
});

test('成本模型：设备口径零额外查询，账号口径每台设备一次查询', () => {
  const u = buildAccountUniverse({ accountCount: 1000 });
  const sims = simulateAllStrategies(u);
  const costDevice = routingCost('device', sims.device, { accountLookupMs: 2 });
  const costAccount = routingCost('account', sims.account, { accountLookupMs: 2 });
  assert.equal(costDevice.extraAccountQueries, 0);
  assert.equal(costAccount.extraAccountQueries, u.deviceCount);
  assert.equal(costAccount.estimatedLookupMsUpperBound, u.deviceCount * 2);
  // 缓存命中降低真实查询数
  const cached = routingCost('account', sims.account, { cacheHitRatio: 0.8 });
  assert.equal(cached.extraAccountQueries, Math.round(u.deviceCount * 0.2));
});

test('准确率画像：账号满分，设备因分裂与重复计入明显更低', () => {
  const u = buildAccountUniverse();
  const sims = simulateAllStrategies(u);
  const aDev = routingAccuracy('device', sims.device);
  const aAcct = routingAccuracy('account', sims.account);
  assert.equal(aAcct.accuracyScore, 1);
  assert.equal(aAcct.splitLeakRate, 0);
  assert.ok(aDev.accuracyScore < 0.9);
  assert.ok(aDev.splitLeakRate > 0.1);
  assert.ok(Math.abs(aDev.duplicateInflation - 0.3) < 1e-9);
  assert.ok(Math.abs(aDev.sampleUnitFidelity - 1 / 1.3) < 1e-9);
});

test('对照表与推荐：canonical 全映射下推荐 account，闸门判定设备假设失效', () => {
  const u = buildAccountUniverse();
  const sims = simulateAllStrategies(u);
  const cmp = compareRouting(sims);
  assert.equal(cmp.rows.length, 3);
  const gate = cmp.gate;
  assert.equal(gate.assumptionHolds, false);
  assert.equal(gate.mustRedoExperiment, true);
  assert.ok(gate.reasons.length >= 3);
  assert.equal(cmp.recommended.choice, 'account');
  assert.equal(cmp.recommended.targetArchitecture, 'account-hash');
  assert.equal(cmp.recommended.migrationPath, 'hybrid');
});

test('闸门在设备与账号一一对应时放行', () => {
  const goodSim = { linkedSplitRate: 0, splitRateAll: 0, deviceToAccountRatio: 1.0 };
  const gate = routingAssumptionGate(goodSim, { linkedShare: 0 });
  assert.equal(gate.assumptionHolds, true);
  assert.equal(gate.mustRedoExperiment, false);
});

test('CI 宽度比等于 sqrt(账号每组样本/设备每组样本)', () => {
  assert.ok(Math.abs(ciWidthRatio({ deviceUsersPerGroup: 13000, accountUsersPerGroup: 10000 }) - Math.sqrt(10000 / 13000)) < 1e-12);
  assert.equal(STRATEGY_META.device.extraAccountLookup, false);
  assert.equal(STRATEGY_META.account.extraAccountLookup, true);
});
