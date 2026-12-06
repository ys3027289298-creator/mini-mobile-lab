import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, generateDevices, estimateGrace, guidanceCoverage, guidanceAtFailure } from '../bench/calibrate-gate.mjs';
import { VENDOR_POLICIES } from '../src/policy.mjs';

const r = run();

test('校准整体通过', () => {
  assert.equal(r.ok, true);
});

// —— 三个数的 ±20% 闸门 ——
test('活跃判定（各厂商宽限）误差 ≤ 20%', () => {
  assert.ok(r.activeDecision.maxErr <= 0.2, `active err ${r.activeDecision.maxErr}`);
  assert.equal(r.activeDecision.withinTolerance, true);
});
test('白名单引导覆盖率误差 ≤ 20%', () => {
  assert.ok(r.whitelistGuidance.maxErr <= 0.2, `guide err ${r.whitelistGuidance.maxErr}`);
});
test('降级分界（安全元件可写率）误差 ≤ 20%', () => {
  assert.ok(r.degradeBoundary.maxErr <= 0.2, `degrade err ${r.degradeBoundary.maxErr}`);
});

// —— 三个数的具体值锁定 ——
test('各厂商宽限估计都落在真值两成内', () => {
  for (const [v, truth] of Object.entries(r.activeDecision.graceTruth)) {
    const est = r.activeDecision.estimated.full[v];
    assert.ok(est !== undefined, `未估计到 ${v}`);
    assert.ok(Math.abs(est - truth) / truth <= 0.2, `${v}: ${est} vs ${truth}`);
  }
});
test('各厂商安全元件可写率估计都落在真值两成内', () => {
  for (const [v, truth] of Object.entries(r.degradeBoundary.seTruth)) {
    const est = r.degradeBoundary.estimated.full[v];
    assert.ok(Math.abs(est - truth) / truth <= 0.2, `${v}: ${est} vs ${truth}`);
  }
});
test('首次开启时引导的有效覆盖明显高于失败时引导', () => {
  assert.ok(r.whitelistGuidance.coverage.full > r.whitelistGuidance.counterexampleAtFailure.full);
  assert.equal(r.whitelistGuidance.counterexampleAtFailure.full, 0);
});

// —— 反例 ——
test('反例：只做引导不做降级，无 SE 权限的机型永远刷不开', () => {
  assert.ok(r.guidanceOnlyCounterexample.failRate > 0.2);
});

// —— 两条路径对照与选型 ——
test('对照表含卡模拟 / 二维码 / 组合三项', () => {
  const routes = r.routes.rows.map((x) => x.route);
  assert.deepEqual(routes.sort(), ['card', 'hybrid', 'qr']);
});
test('卡模拟覆盖不足 90%，被覆盖率下限淘汰', () => {
  assert.ok(r.routes.cardOnly.coverage < 0.9);
  assert.notEqual(r.routes.chosen, 'card');
});
test('组合路径速度优于纯二维码', () => {
  const qr = r.routes.rows.find((x) => x.route === 'qr');
  const hybrid = r.routes.rows.find((x) => x.route === 'hybrid');
  assert.ok(hybrid.ms < qr.ms);
});
test('选定路径为组合（覆盖 100% 且速度占优）', () => {
  assert.equal(r.routes.chosen, 'hybrid');
});

// —— 同一张卡刷两次 ——
test('同一张卡刷两次结果稳定', () => {
  assert.equal(r.replay.sameCardTwiceStable, true);
});
test('整段 trace 重放稳定', () => {
  assert.equal(r.replay.traceStable, true);
});

// —— 训练/测试分段误差 ——
test('训练段与测试段的估计都落在全量参照的两成内', () => {
  for (const [v, e] of Object.entries(r.activeDecision.errs)) {
    assert.ok(e.train <= 0.2, `${v} train ${e.train}`);
    assert.ok(e.test <= 0.2, `${v} test ${e.test}`);
  }
});
test('引导覆盖率训练/测试段误差 ≤ 20%', () => {
  assert.ok(r.whitelistGuidance.err.train <= 0.2);
  assert.ok(r.whitelistGuidance.err.test <= 0.2);
});
test('降级分界训练/测试段误差 ≤ 20%', () => {
  for (const [v, e] of Object.entries(r.degradeBoundary.errs)) {
    assert.ok(e.train <= 0.2, `${v} train ${e.train}`);
    assert.ok(e.test <= 0.2, `${v} test ${e.test}`);
  }
});
test('estimateGrace 对宽限两侧都有样本的厂商给出估计', () => {
  const { devices } = generateDevices({ seed: 7, n: 2000 });
  const est = estimateGrace(devices);
  assert.ok(Object.keys(est).length >= 3);
});
test('引导在失败时有效覆盖为 0', () => {
  const { devices } = generateDevices({ n: 800 });
  assert.equal(guidanceAtFailure(devices).rate, 0);
  assert.ok(guidanceCoverage(devices).rate > 0);
});
test('厂商策略里前台服务能在多数厂商撑住（事故主要来自没进白名单）', () => {
  const holds = Object.values(VENDOR_POLICIES).filter((p) => p.fgsHolds).length;
  assert.ok(holds >= 5);
});
