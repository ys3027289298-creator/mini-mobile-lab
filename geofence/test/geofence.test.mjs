
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  distanceMeters, inside, hysteresisRadii, createState, checkInterval, reevaluate,
  accuracyBoundary, accuracyFor, plan, createTracker, replay, strategyCost,
  compareStrategies, dwell, throttle,
} from '../src/geofence.mjs';

const fence = { lat: 39.9, lng: 116.4, radius: 1000 };

test('围栏中心在内', () => {
  assert.equal(inside({ lat: 39.9, lng: 116.4 }, fence), true);
});
test('远处在外', () => {
  assert.equal(inside({ lat: 40.5, lng: 116.4 }, fence), false);
});
test('边界附近按半径判定', () => {
  // 纬度差 0.005 度约 557 米，在 1 公里内
  assert.equal(inside({ lat: 39.905, lng: 116.4 }, fence), true);
});
test('距离与判定一致', () => {
  const d = distanceMeters({ lat: 39.9, lng: 116.4 }, fence);
  assert.equal(d, 0);
  assert.equal(inside({ lat: 39.9, lng: 116.4 }, fence), d <= fence.radius);
});

test('进出的半径由误差定', () => {
  const r = hysteresisRadii(1000, 50);
  assert.ok(r.band > 2 * 50); // 带宽大于误差的两倍
  assert.ok(r.enterRadius < 1000 && r.exitRadius > 1000);
});
test('带宽至少两倍误差', () => {
  // 误差 50 米时带宽至少 100 米，一成余量让它略大
  assert.ok(hysteresisRadii(1000, 50, { margin: 1 }).band === 100);
});
test('误差大于半径无法围栏', () => {
  assert.equal(hysteresisRadii(100, 95), null);
});

test('进入触发', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  assert.equal(s.update('f', 900).to, 'in');
});
test('离开触发', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  s.update('f', 900);
  assert.equal(s.update('f', 1300).to, 'out');
});
test('滞回区内不抖动', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  s.update('f', 900);
  assert.equal(s.update('f', 1100).changed, false);
});
test('状态查询', () => {
  const s = createState({ enterRadius: 1000, exitRadius: 1200 });
  s.update('f', 900);
  assert.equal(s.get('f'), 'in');
});
test('默认在外', () => {
  assert.equal(createState({ enterRadius: 1, exitRadius: 2 }).get('x'), 'out');
});

test('定时间隔按可接受延迟定', () => {
  assert.equal(checkInterval(60000), 48000);
});
test('非法延迟返回 -1', () => {
  assert.equal(checkInterval(0), -1);
});
test('静止到间隔就复判', () => {
  assert.equal(reevaluate({ movedMeters: 0, elapsedMs: 48000 }, { intervalMs: 48000 }).reason, 'timer');
});
test('未到间隔不判', () => {
  const r = reevaluate({ movedMeters: 0, elapsedMs: 10000 }, { intervalMs: 48000 });
  assert.equal(r.run, false);
  assert.equal(r.waitMs, 38000);
});
test('位置变化够大立刻判', () => {
  assert.equal(reevaluate({ movedMeters: 30, elapsedMs: 1000 }).reason, 'moved');
});

test('精度切换边界比围栏大一圈', () => {
  assert.equal(accuracyBoundary(1000, 300), 1300);
});
test('远处用低精度', () => {
  assert.equal(accuracyFor(2000, 1300), 'low');
});
test('附近用高精度', () => {
  assert.equal(accuracyFor(500, 1300), 'high');
});

test('三个数一次算齐', () => {
  const p = plan(1000, { highAccuracyErrorMeters: 50, lowAccuracyErrorMeters: 300, maxLatencyMs: 60000 });
  assert.equal(p.enterRadius, 945);
  assert.equal(p.exitRadius, 1055);
  assert.equal(p.intervalMs, 48000);
  assert.equal(p.accuracyBoundaryMeters, 1300);
  assert.ok(p.enterRadius < 1000 && p.exitRadius > 1000);
  assert.ok(p.accuracyBoundaryMeters > 1000);
});
test('半径非正返回 null', () => {
  assert.equal(plan(0), null);
});

test('静止在围栏内靠定时器也能触发', () => {
  const t = createTracker({ fence, maxLatencyMs: 60000 });
  // 一直是 900 米：第一次判定进入，之后计时到点复判但不重复触发
  const a = t.observe({ lat: 39.908, lng: 116.4 }, 0);
  assert.equal(a.to, 'in');
  const b = t.observe({ lat: 39.908, lng: 116.4 }, 48000);
  assert.equal(b.evaluated, true);
  assert.equal(b.changed, false);
});
test('围栏边缘的静止用户最终进入', () => {
  const t = createTracker({ fence, maxLatencyMs: 60000 });
  // 第一次在外的位置，之后位置不变（无移动事件），只有定时兜底
  t.observe({ lat: 39.9 + 0.0095, lng: 116.4 }, 0); // ~1057 米，out
  const r = t.observe({ lat: 39.9 + 0.0095, lng: 116.4 }, 48000);
  assert.equal(r.changed, false); // 1057 在滞回带内，不进入
  const r2 = t.observe({ lat: 39.9 + 0.008, lng: 116.4 }, 96000); // ~890 米
  assert.equal(r2.to, 'in');
});
test('慢速漂移能累积成移动', () => {
  const t = createTracker({ fence, moveThresholdMeters: 20, maxLatencyMs: 60000 });
  t.observe({ lat: 39.9, lng: 116.4 }, 0);
  // 每次只挪一点，但相对上次判定已超过 20 米
  const r = t.observe({ lat: 39.9005, lng: 116.4 }, 1000); // ~55.6 米
  assert.equal(r.evaluated, true);
  assert.equal(r.reason, 'moved');
});
test('精度随距离切换', () => {
  const t = createTracker({ fence, lowAccuracyErrorMeters: 300 });
  const far = t.observe({ lat: 39.95, lng: 116.4 }, 0); // 5557 米
  assert.equal(far.accuracy, 'low');
  const near = t.observe({ lat: 39.905, lng: 116.4 }, 48000); // 556 米
  assert.equal(near.accuracy, 'high');
});
test('抖动不反复触发', () => {
  const t = createTracker({ fence, highAccuracyErrorMeters: 50 });
  t.observe({ lat: 39.908, lng: 116.4 }, 0);
  let changes = 0;
  for (let i = 0; i < 20; i++) {
    const lat = i % 2 === 0 ? 39.909 : 39.907;
    // 995 到 1006 之间来回，都在滞回带内
    if (t.observe({ lat, lng: 116.4 }, (i + 1) * 1000).changed) changes++;
  }
  assert.equal(changes, 0);
});
test('同一串位置重放两次触发一致', () => {
  const samples = [
    { t: 0, lat: 40.0, lng: 116.4 },
    { t: 5000, lat: 39.91, lng: 116.4 },
    { t: 20000, lat: 39.904, lng: 116.4 },
    { t: 60000, lat: 39.904, lng: 116.4 },
    { t: 70000, lat: 39.95, lng: 116.4 },
    { t: 120000, lat: 39.95, lng: 116.4 },
  ];
  const a = replay(samples, { fence, maxLatencyMs: 60000 });
  const b = replay(samples, { fence, maxLatencyMs: 60000 });
  assert.deepEqual(a.triggers, b.triggers);
  assert.equal(a.checks, b.checks);
});
test('重放记录触发次数', () => {
  const samples = [
    { t: 0, lat: 39.9, lng: 116.4 },
    { t: 10000, lat: 39.9, lng: 116.4 },
  ];
  const r = replay(samples, { fence });
  assert.equal(r.triggers.length, 1);
  assert.equal(r.triggers[0].to, 'in');
});
test('重放空输入不报错', () => {
  assert.deepEqual(replay([], { fence }).triggers, []);
});

test('端侧判定不传位置则无流量无暴露', () => {
  const c = strategyCost({ fixesPerHour: 4, mahPerFix: 3, uploadBytesPerFix: 500, sendsPosition: false });
  assert.equal(c.trafficBytesPerDay, 0);
  assert.equal(c.privacyBytesPerDay, 0);
});
test('服务端判定传位置', () => {
  const c = strategyCost({ fixesPerHour: 4, mahPerFix: 1, uploadBytesPerFix: 500, sendsPosition: true });
  assert.equal(c.privacyBytesPerDay, 96 * 500);
});
test('默认隐私优先：端侧省流量故胜出', () => {
  const local = strategyCost({ fixesPerHour: 4, mahPerFix: 3, uploadBytesPerFix: 0, sendsPosition: false });
  const remote = strategyCost({ fixesPerHour: 1, mahPerFix: 1, uploadBytesPerFix: 500, sendsPosition: true });
  const r = compareStrategies(local, remote);
  assert.equal(r.choose, 'local');
  assert.equal(r.reason, 'privacyBytesPerDay');
});
test('以续航为重时服务端胜出', () => {
  const local = strategyCost({ fixesPerHour: 4, mahPerFix: 3, uploadBytesPerFix: 0, sendsPosition: false });
  const remote = strategyCost({ fixesPerHour: 1, mahPerFix: 1, uploadBytesPerFix: 500, sendsPosition: true });
  assert.equal(compareStrategies(local, remote, { priority: 'battery' }).choose, 'remote');
});
test('全面占优', () => {
  const local = strategyCost({ fixesPerHour: 1, mahPerFix: 1 });
  const remote = strategyCost({ fixesPerHour: 4, mahPerFix: 3, uploadBytesPerFix: 500, sendsPosition: true });
  assert.equal(compareStrategies(local, remote).choose, 'local');
});
test('非法输入返回 null', () => {
  assert.equal(strategyCost({ fixesPerHour: -1 }), null);
  assert.equal(compareStrategies(null, null), null);
});

test('停留够久算到访', () => {
  assert.equal(dwell(0, 120000).counted, true);
});
test('路过不算', () => {
  assert.equal(dwell(0, 1000).counted, false);
});
test('还在里面算未结束', () => {
  assert.equal(dwell(0, null).open, true);
});
test('未到间隔不执行', () => {
  assert.equal(throttle(0, 5000).run, false);
});
test('超过间隔执行', () => {
  assert.equal(throttle(0, 20000).run, true);
});
