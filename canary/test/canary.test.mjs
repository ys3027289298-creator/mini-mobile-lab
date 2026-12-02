
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fnv1a,
  stratumOf,
  stableRank,
  assignStratified,
  stratifiedAssign,
  rankCutoffs,
  randomAssign,
  summarizeGroups,
  minSampleProportion,
  minSampleMean,
  evaluateGate,
  rollbackLatencyMs,
  isBackwardCompatible,
} from '../src/canary.mjs';

test('哈希稳定', () => {
  assert.equal(fnv1a('d1'), fnv1a('d1'));
  assert.notEqual(fnv1a('d1'), fnv1a('d2'));
});

test('层键包含机型系统地域', () => {
  const k = stratumOf({ model: 'Pixel8', os: '14.2', region: 'CN' });
  assert.equal(k, 'Pixel8|14|CN');
});
test('长尾机型折叠进 other', () => {
  const k = stratumOf({ model: 'RareX', os: '13', region: 'US' }, { rareModels: ['RareX'] });
  assert.equal(k, 'other|13|US');
});

test('稳定排名落在 0~1', () => {
  const r = stableRank('dev-1', 'exp-42');
  assert.ok(r >= 0 && r < 1);
});
test('边界：0 全不取、100 全取', () => {
  const devices = [{ id: 'a', model: 'M', os: '14', region: 'CN' }];
  assert.equal(assignStratified(devices, 0, 'e').size, 0);
  assert.equal(assignStratified(devices, 100, 'e').size, 1);
  assert.equal(randomAssign('a', 0, 'e'), false);
  assert.equal(randomAssign('a', 100, 'e'), true);
});

test('同一批设备重放两次分组完全一致', () => {
  const devices = [];
  for (let i = 0; i < 2000; i++) devices.push({ id: `d${i}`, model: i % 3 ? 'Big' : 'Small', os: '14', region: 'CN' });
  const a = assignStratified(devices, 5, 'exp-42');
  const b = assignStratified(devices, 5, 'exp-42');
  assert.deepEqual([...a].sort(), [...b].sort());
});

test('分层保底：每个非空层至少取到 1 台，随机方案小层可能为零', () => {
  const devices = [];
  let id = 0;
  for (const model of ['Big', 'Small']) {
    for (let i = 0; i < (model === 'Big' ? 5000 : 24); i++) {
      devices.push({ id: `d${id++}`, model, os: '14', region: 'CN' });
    }
  }
  const gA = assignStratified(devices, 5, 'e');
  const gB = new Set(devices.filter((d) => randomAssign(d.id, 5, 'e')).map((d) => d.id));
  const sA = summarizeGroups(devices, gA, (d) => stratumOf(d));
  const sB = summarizeGroups(devices, gB, (d) => stratumOf(d));
  // 方案 A 硬性保证：全覆盖、最小层非零
  assert.ok(sA.minTaken >= 1);
  assert.equal(sA.covered, sA.strata);
  // 方案 B 在多次抽样下会出现零分层；这里断言其覆盖不超过 A
  assert.ok(sB.covered <= sA.covered);
});

test('扩量单调：5% 命中的设备在 10% 全部保留', () => {
  const devices = [];
  for (let i = 0; i < 3000; i++) devices.push({ id: `d${i}`, model: ['A', 'B'][i % 2], os: '14', region: 'CN' });
  const small = assignStratified(devices, 5, 'e');
  const big = assignStratified(devices, 10, 'e');
  for (const id of small) assert.ok(big.has(id));
});

test('单设备分层判定与批量结果一致（阈值下发）', () => {
  const devices = [];
  for (let i = 0; i < 500; i++) devices.push({ id: `d${i}`, model: 'M', os: '14', region: 'CN' });
  const batch = assignStratified(devices, 5, 'e');
  const cutoffs = rankCutoffs(devices, 5, 'e');
  const cutoff = cutoffs.get(stratumOf(devices[0]));
  for (const d of devices) {
    assert.equal(stratifiedAssign(d, 5, 'e', { rankCutoff: cutoff }), batch.has(d.id));
  }
});

test('万级设备（含哈希碰撞）批量与游标判定仍严格一致', () => {
  const devices = [];
  for (let i = 0; i < 20000; i++) devices.push({ id: `d${i}`, model: 'M', os: '14', region: 'CN' });
  const batch = assignStratified(devices, 5, 'e');
  const cutoffs = rankCutoffs(devices, 5, 'e');
  const cutoff = cutoffs.get(stratumOf(devices[0]));
  for (const d of devices) {
    assert.equal(stratifiedAssign(d, 5, 'e', { rankCutoff: cutoff }), batch.has(d.id));
  }
});

test('比例样本量：小劣化要大样本，平方关系', () => {
  const n3x = minSampleProportion(0.005, 2);   // 崩溃率 0.5% → 1.5%（3 倍）
  const n2pp = minSampleProportion(0.98, 0.0204); // 首屏成功率 98% → 约 96%（-2pp）
  assert.ok(n3x > 1000);
  assert.ok(n2pp > 200);
  // Δ 减半，样本量约 4 倍（取整带来少量误差）
  const big = minSampleMean(300, 50);
  const small = minSampleMean(300, 25);
  assert.ok(Math.abs(small / big - 4) < 0.35);
});
test('连续指标样本量为正整数', () => {
  const n = minSampleMean(300, 100);
  assert.ok(n > 0 && Number.isInteger(n));
});

test('门禁全过', () => {
  assert.equal(evaluateGate({ p50LatencyDeltaMs: 10, firstScreenRate: 0.995, launchFail: 0.005, crashRate: 0.003, crashRelLift: 1 }).pass, true);
});
test('前置指标超线即停', () => {
  const r = evaluateGate({ p50LatencyDeltaMs: 80, firstScreenRate: 0.99, launchFail: 0.005, crashRate: 0.003, crashRelLift: 1 });
  assert.equal(r.pass, false);
  assert.deepEqual(r.breaches, ['startup_latency']);
});
test('崩溃绝对护栏与相对劣化同时满足才判停', () => {
  assert.equal(evaluateGate({ crashRate: 0.02, crashRelLift: 3 }).pass, false);
  // 只有相对劣化但没超绝对线，不触发（小样本噪声）
  assert.equal(evaluateGate({ crashRate: 0.002, crashRelLift: 3 }).pass, true);
});

test('回滚延迟由拉取周期定出', () => {
  const r = rollbackLatencyMs({ pullPeriodMs: 30 * 60_000 });
  assert.ok(r.push < r.typical && r.typical < r.worst);
  assert.throws(() => rollbackLatencyMs({ pullPeriodMs: 0 }), /bad/);
});

test('加可选字段兼容，删字段不兼容', () => {
  assert.equal(isBackwardCompatible({ removed: ['oldField'] }).ok, false);
  assert.equal(isBackwardCompatible({ changedType: ['id'] }).breaking[0], 'type:id');
  assert.equal(isBackwardCompatible({}).ok, true);
});
