
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  steps, cadence, splitByDay, distance,
  walkSteps, dailyLimit, checkDaily, timestampOk,
  attributeByDevice, trustScore, redemptionRoute, reviewRatio,
} from '../src/pedometer.mjs';

const wave = (n, gap) => Array.from({ length: n }, (_, i) => ({ t: i * gap, v: 2 }));
test('简单步伐计数', () => {
  assert.equal(steps(wave(5, 400)), 5);
});
test('间隔太短被去抖', () => {
  // 涨幅一直在阈值之上、但每次间隔不足 250ms，只算一步
  assert.equal(steps(wave(5, 50)), 1);
});
test('低于阈值不算', () => {
  assert.equal(steps([{ t: 0, v: 0.1 }]), 0);
});
test('步频在合理区间', () => {
  assert.equal(cadence([0, 500, 1000, 1500]).valid, true);
});
test('步频过低无效', () => {
  assert.equal(cadence([0, 10000]).valid, false);
});
test('样本不足无效', () => {
  assert.equal(cadence([0]).valid, false);
});
test('按日拆分', () => {
  const r = splitByDay([Date.UTC(2026, 0, 1, 10), Date.UTC(2026, 0, 2, 10)]);
  assert.equal(r.length, 2);
});
test('同一天累加', () => {
  const r = splitByDay([Date.UTC(2026, 0, 1, 10), Date.UTC(2026, 0, 1, 12)]);
  assert.equal(r[0].count, 2);
});
test('距离按身高估算', () => {
  assert.ok(distance(1000, 170) > 0);
});
test('步数翻倍距离翻倍', () => {
  assert.equal(distance(2000, 170), distance(1000, 170) * 2);
});

test('步行判定：峰值和频率都在区间内才计步', () => {
  // 每秒两步、幅值过阈值，是正常走路
  assert.equal(walkSteps(wave(10, 500)).count, 10);
});
test('坐车抖动：峰值过阈值但频率不对，整段不计', () => {
  // 间隔 100ms 的密集振动，频率远超步行区间
  assert.equal(walkSteps(wave(20, 100)).count, 0);
});
test('生理上限：默认值能挡住一天二十万步', () => {
  assert.ok(dailyLimit() < 200000);
  assert.equal(checkDaily(200000).ok, false);
  assert.equal(checkDaily(30000).ok, true);
});
test('上限由极限步频和极限时长定出，留有余量', () => {
  const bare = 240 * 60 * 6;
  assert.ok(dailyLimit() > bare);
});
test('时间戳偏差在容忍度内放行', () => {
  assert.equal(timestampOk(1000, 1000 + 600, { latencyMs: 300, factor: 3 }), true);
});
test('时间戳改早超过容忍度被拒绝', () => {
  // 摊到前一天，偏差是一天，远超网络延迟
  assert.equal(timestampOk(0, 86400000), false);
});
test('同设备多账号只计给最先登录的', () => {
  const r = attributeByDevice([
    { account: 'a', device: 'd1', loginAt: 100, steps: 8000 },
    { account: 'b', device: 'd1', loginAt: 200, steps: 8000 },
  ]);
  assert.equal(r[0].credited, 8000);
  assert.equal(r[1].credited, 0);
  assert.equal(r[1].reason, 'duplicate_device');
});
test('不同设备各自计步', () => {
  const r = attributeByDevice([
    { account: 'a', device: 'd1', loginAt: 100, steps: 8000 },
    { account: 'b', device: 'd2', loginAt: 200, steps: 5000 },
  ]);
  assert.equal(r[1].credited, 5000);
});
test('评分：稳定设备加规律上报加无异常得高分', () => {
  const s = trustScore({ deviceStability: 1, regularity: 1, anomalies: 0 });
  assert.equal(s, 1);
});
test('评分：历史异常拉低分数', () => {
  const clean = trustScore({ deviceStability: 1, regularity: 1, anomalies: 0 });
  const dirty = trustScore({ deviceStability: 1, regularity: 1, anomalies: 4 });
  assert.ok(dirty < clean);
});
test('评分低的走人工，高的直接通过', () => {
  assert.equal(redemptionRoute(0.3), 'manual');
  assert.equal(redemptionRoute(0.9), 'auto');
});
test('审核比例是送审单数除以兑换单数', () => {
  assert.equal(reviewRatio(1, 4), 0.25);
  assert.equal(reviewRatio(0, 0), 0);
});
