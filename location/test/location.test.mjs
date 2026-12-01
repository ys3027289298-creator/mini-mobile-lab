
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  haversineM,
  noiseFloorM,
  snapThreshold,
  deriveThresholdM,
  createLocationReporter,
  fixEnergyMah,
  planEnergyMah,
  netBenefit,
  wouldBeDemoted,
  selectStrategy,
  DEFAULT_THRESHOLD_M,
  EMPIRICAL_STATIC_CUT,
  HIGH_ACCURACY_MULTIPLIER,
} from '../src/location.mjs';

// ---------- 噪声与阈值 ----------

test('噪声地板取 p75 并线性插值', () => {
  const xs = [4, 5, 6, 7, 8];
  assert.equal(noiseFloorM(xs, { q: 0.75 }), 7);
  assert.equal(noiseFloorM([4, 8], { q: 0.5 }), 6);
});
test('噪声地板拒绝空输入与非法分位', () => {
  assert.equal(noiseFloorM([]), -1);
  assert.equal(noiseFloorM(null), -1);
  assert.equal(noiseFloorM([1, 2], { q: 0 }), -1);
  assert.equal(noiseFloorM([-1, 0]), -1);
});

test('吸附保留 20m 工作点', () => {
  assert.equal(snapThreshold(20), 20);
  assert.equal(snapThreshold(21), 20);
});
test('几何阶梯吸附误差处处小于两成', () => {
  for (let raw = 5; raw <= 200; raw += 0.5) {
    const rung = snapThreshold(raw);
    assert.ok(Math.abs(rung - raw) / raw <= 0.2, `raw=${raw} rung=${rung}`);
  }
});
test('非法阈值输入返回 -1', () => {
  assert.equal(snapThreshold(0), -1);
  assert.equal(snapThreshold(NaN), -1);
});

test('典型精度下阈值落在 20m 档，误差为零', () => {
  // 实测精度：p75 约 10m，k=2 → 20m
  const acc = [6, 7, 8, 9, 10, 10, 11, 12, 14, 16];
  const t = deriveThresholdM(acc);
  assert.equal(t, DEFAULT_THRESHOLD_M);
  assert.ok(Math.abs(t - DEFAULT_THRESHOLD_M) / DEFAULT_THRESHOLD_M <= 0.2);
});
test('采样时机不同不换档：全量与奇偶子集同档', () => {
  const acc = Array.from({ length: 30 }, (_, i) => 8 + (i % 7) + (i % 3) * 0.4);
  const full = deriveThresholdM(acc);
  const evens = deriveThresholdM(acc.filter((_, i) => i % 2 === 0));
  const odds = deriveThresholdM(acc.filter((_, i) => i % 2 === 1));
  assert.equal(evens, full);
  assert.equal(odds, full);
});
test('阈值夹紧到可用区间', () => {
  assert.equal(deriveThresholdM([1, 1, 1]), 5);
  const big = deriveThresholdM([90, 95, 100]);
  assert.ok(big <= 200);
});
test('阈值非法输入返回 -1', () => {
  assert.equal(deriveThresholdM([]), -1);
  assert.equal(deriveThresholdM([10], { k: 0 }), -1);
});

// ---------- 距离与上报状态机 ----------

test('大圆距离：赤道一度经度约 111.2km', () => {
  const d = haversineM({ lat: 0, lng: 0 }, { lat: 0, lng: 1 });
  assert.ok(Math.abs(d - 111195) / 111195 < 0.01);
  assert.equal(haversineM({ lat: 30, lng: 10 }, { lat: 30, lng: 10 }), 0);
});
test('距离非法坐标返回 -1', () => {
  assert.equal(haversineM({ lat: null, lng: 0 }, { lat: 0, lng: 0 }), -1);
});

test('首点必报，静止抖动不过阈值则静默', () => {
  const rep = createLocationReporter({ thresholdM: 20, maxGapMs: 1e15 });
  assert.equal(rep.ingest({ lat: 0, lng: 0, ts: 0 }).report, true);
  // 确定性圆周抖动，半径 8m，60 个点
  for (let i = 1; i <= 60; i++) {
    const ang = i * 2.39996;
    const dLat = (8 * Math.cos(ang)) / 111195;
    const dLng = (8 * Math.sin(ang)) / 111195;
    const r = rep.ingest({ lat: dLat, lng: dLng, ts: i * 30000 });
    assert.equal(r.report, false);
  }
  assert.equal(rep.reportCount, 1);
});
test('20m 阈值把静止上报砍掉约九成（对照固定 30s 轮询）', () => {
  const n = 61;
  const rep = createLocationReporter({ thresholdM: DEFAULT_THRESHOLD_M, maxGapMs: 1e15 });
  for (let i = 0; i < n; i++) {
    const ang = i * 2.39996;
    rep.ingest({
      lat: (8 * Math.cos(ang)) / 111195,
      lng: (8 * Math.sin(ang)) / 111195,
      ts: i * 30000,
    });
  }
  const oldReports = n; // 旧策略：每 30s 一次，静止也报
  const cut = (oldReports - rep.reportCount) / (oldReports - 1);
  assert.ok(cut >= EMPIRICAL_STATIC_CUT, `cut=${cut}`);
});
test('阈值太小等于没省：5m 阈值下噪声也在触发', () => {
  const small = createLocationReporter({ thresholdM: 5, maxGapMs: 1e15 });
  const proper = createLocationReporter({ thresholdM: 20, maxGapMs: 1e15 });
  for (let i = 0; i < 40; i++) {
    const ang = i * 2.39996;
    const fix = { lat: (8 * Math.cos(ang)) / 111195, lng: (8 * Math.sin(ang)) / 111195, ts: i * 30000 };
    small.ingest(fix);
    proper.ingest(fix);
  }
  assert.ok(small.reportCount > 1);
  assert.equal(proper.reportCount, 1);
});
test('真实位移过阈值即报，并把锚点更新到新位置', () => {
  const rep = createLocationReporter({ thresholdM: 20 });
  rep.ingest({ lat: 0, lng: 0, ts: 0 });
  const r = rep.ingest({ lat: 0, lng: 0.0003, ts: 30000 }); // 约 33m
  assert.equal(r.report, true);
  assert.equal(r.reason, 'distance');
  assert.deepEqual(rep.anchor, { lat: 0, lng: 0.0003, ts: 30000 });
});
test('超时兜底心跳：不动也按 maxGap 报一次', () => {
  const rep = createLocationReporter({ thresholdM: 20, maxGapMs: 300000 });
  rep.ingest({ lat: 0, lng: 0, ts: 0 });
  assert.equal(rep.ingest({ lat: 0, lng: 0, ts: 299000 }).report, false);
  const r = rep.ingest({ lat: 0, lng: 0, ts: 301000 });
  assert.equal(r.report, true);
  assert.equal(r.reason, 'heartbeat');
});
test('同一条轨迹重放两次，上报次数与原因完全一致', () => {
  const track = [
    { lat: 0, lng: 0, ts: 0 },
    { lat: 0.0001, lng: 0, ts: 30000 },
    { lat: 0.0003, lng: 0, ts: 60000 },
    { lat: 0.00031, lng: 0, ts: 90000 },
    { lat: 0.0006, lng: 0, ts: 400000 },
  ];
  const run = () => {
    const rep = createLocationReporter({ thresholdM: 20, maxGapMs: 300000 });
    return track.map((f) => rep.ingest(f));
  };
  assert.deepEqual(run(), run());
});
test('非法状态机构参返回 null，坏点不污染状态', () => {
  assert.equal(createLocationReporter({ thresholdM: 0 }), null);
  const rep = createLocationReporter({ thresholdM: 20 });
  assert.equal(rep.ingest({ lat: 0, lng: 0, ts: 0 }).report, true);
  assert.equal(rep.ingest({ ts: 1000 }).report, false);
  assert.equal(rep.reportCount, 1);
});

// ---------- 耗电模型与净收益 ----------

test('单次定位耗电 = 启动成本 + 时长 × 维持功耗', () => {
  assert.equal(fixEnergyMah({ startCostMah: 2, onMs: 1000, holdPowerMahPerMs: 0.001 }), 3);
});
test('高精度模式耗电为普通模式三倍', () => {
  const args = { startCostMah: 2, onMs: 1000, holdPowerMahPerMs: 0.001 };
  assert.equal(
    fixEnergyMah({ ...args, accuracyMode: 'high' }),
    fixEnergyMah({ ...args, accuracyMode: 'balanced' }) * HIGH_ACCURACY_MULTIPLIER,
  );
});
test('单次耗电非法入参返回 -1', () => {
  assert.equal(fixEnergyMah({ startCostMah: -1, onMs: 1, holdPowerMahPerMs: 1 }), -1);
  assert.equal(fixEnergyMah({ startCostMah: 1, onMs: 1, holdPowerMahPerMs: 1, accuracyMode: 'x' }), -1);
});

test('间隔短于会话时长时合并为一次长会话，只启动一次', () => {
  // 启动成本主导：合并省下的是重复启动，维持功耗占比小
  const args = { horizonMs: 600000, sessionMs: 20000, startCostMah: 10, holdPowerMahPerMs: 0.0001 };
  const merged = planEnergyMah({ ...args, intervalMs: 10000 }); // 10s < 20s，合并
  const split = planEnergyMah({ ...args, intervalMs: 30000 }); // 30s > 20s，每次都冷启动
  // 合并：1 次启动 + 全程开启；拆分：20 次启动 + 20×会话时长
  assert.equal(merged, 10 + 600000 * 0.0001);
  assert.equal(split, 20 * 10 + 20 * 20000 * 0.0001);
  assert.ok(merged < split);
});
test('拉长间隔耗电单调下降（非线性由启动成本主导）', () => {
  const args = { horizonMs: 1800000, sessionMs: 5000, startCostMah: 10, holdPowerMahPerMs: 0.001 };
  const e30 = planEnergyMah({ ...args, intervalMs: 30000 });
  const e60 = planEnergyMah({ ...args, intervalMs: 60000 });
  const e300 = planEnergyMah({ ...args, intervalMs: 300000 });
  assert.ok(e60 < e30);
  assert.ok(e300 < e60);
});
test('规划耗电高精度同样乘三倍，非法入参返回 -1', () => {
  const args = { horizonMs: 600000, intervalMs: 60000, sessionMs: 5000, startCostMah: 10, holdPowerMahPerMs: 0.001 };
  assert.equal(
    planEnergyMah({ ...args, accuracyMode: 'high' }),
    planEnergyMah({ ...args, accuracyMode: 'balanced' }) * HIGH_ACCURACY_MULTIPLIER,
  );
  assert.equal(planEnergyMah({ ...args, intervalMs: 0 }), -1);
});

test('净收益为正才值得调阈值', () => {
  const good = netBenefit({ oldReports: 100, newReports: 10, fixCostMah: 0.5 });
  assert.equal(good.netMah, 45);
  assert.equal(good.worthIt, true);
});
test('净收益持平或为负都不调整', () => {
  const flat = netBenefit({ oldReports: 50, newReports: 50, fixCostMah: 0.5 });
  assert.equal(flat.netMah, 0);
  assert.equal(flat.worthIt, false);
  const loss = netBenefit({ oldReports: 20, newReports: 10, fixCostMah: 0.5, extraCostMah: 100 });
  assert.equal(loss.worthIt, false);
});
test('净收益非法入参返回 null', () => {
  assert.equal(netBenefit({ oldReports: -1, newReports: 1, fixCostMah: 1 }), null);
  assert.equal(netBenefit(null), null);
});
test('工厂函数收到 null 不抛错，返回哨兵', () => {
  assert.equal(fixEnergyMah(null), -1);
  assert.equal(planEnergyMah(null), -1);
  assert.equal(selectStrategy(null), null);
  assert.equal(createLocationReporter(null), null);
});

// ---------- 后台策略 ----------

test('后台轮询快于系统下限会被降级', () => {
  assert.equal(wouldBeDemoted(30000), true);
  assert.equal(wouldBeDemoted(10 * 60 * 1000), false);
  assert.equal(wouldBeDemoted(0), null);
});

test('前台走距离触发，允许高精度', () => {
  const s = selectStrategy({ appState: 'foreground', accuracyMode: 'high', deliveryActive: true });
  assert.equal(s.trigger, 'distance');
  assert.equal(s.selfPolling, true);
  assert.equal(s.accuracyMode, 'high');
  assert.equal(s.downgraded, false);
});
test('后台不自轮询，挂系统显著位置变化，粒度约几百米', () => {
  const s = selectStrategy({ appState: 'background' });
  assert.equal(s.trigger, 'significant-change');
  assert.equal(s.selfPolling, false);
  assert.ok(s.minSpacingM >= 500);
});
test('后台申请高精度被驳回并标记降级', () => {
  const s = selectStrategy({ appState: 'background', accuracyMode: 'high' });
  assert.equal(s.accuracyMode, 'balanced');
  assert.equal(s.downgraded, true);
});
test('省电模式下退成心跳，不做位置唤醒', () => {
  const s = selectStrategy({ appState: 'background', powerSaver: true });
  assert.equal(s.trigger, 'heartbeat');
  assert.equal(s.selfPolling, false);
  assert.equal(s.locationWake, false);
  assert.ok(s.heartbeatMs > 0);
});
test('非法前后台状态返回 null', () => {
  assert.equal(selectStrategy({ appState: 'limbo' }), null);
});
