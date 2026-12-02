
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  simplifyThreshold, filterByAccuracy, filterBySpeed, decimate,
  smoothFilter, evaluate, chooseMethod, processTrack, detectCrs,
  unifyCrs, pointDistance,
} from '../src/track.mjs';
import { gcjDelta, wgsToGcj, gcjToWgs } from '../src/crs.mjs';

// ---- 抽稀阈值由精度定出，不能拍固定值 ----
test('抽稀阈值取精度半径的两倍（中位数）', () => {
  const pts = [10, 15, 20, 25, 30].map((accuracy, i) => ({ x: i, y: 0, accuracy }));
  assert.equal(simplifyThreshold(pts), 40); // 中位数 20 × 2
});
test('个别飞点的大精度不抬高整条轨迹的阈值', () => {
  const pts = [10, 12, 500, 14].map((accuracy, i) => ({ x: i, y: 0, accuracy }));
  // 中位数在 12~14 之间，不被 500 带偏；阈值仍在 2 倍精度的两成内
  const t = simplifyThreshold(pts);
  assert.ok(Math.abs(t - 26) / 26 <= 0.2);
});
test('原始问题复现：固定 5m 阈值小于精度，噪声被当成真实位移', () => {
  // 直路 100m，点沿 x 走但带 ±8m 横向噪声，精度 20m
  const pts = Array.from({ length: 21 }, (_, i) => ({ x: i * 5, y: (i % 2 ? 8 : -8), accuracy: 20, t: i * 1000 }));
  const fixed5 = decimate(pts, 5); // 旧做法：阈值 5m < 精度 20m
  const adaptive = decimate(pts, simplifyThreshold(pts)); // 新做法：阈值 40m
  assert.ok(adaptive.length < fixed5.length);
  // 自适应阈值抹平了横向抖动：保留点基本贴在直线上
  const maxWobble = Math.max(...adaptive.map((p) => Math.abs(p.y)));
  assert.ok(maxWobble <= 8);
});

// ---- 室内点按精度过滤，阈值来自可接受最大偏差 ----
test('精度差于可接受偏差的点直接丢弃', () => {
  const pts = [
    { x: 0, y: 0, accuracy: 15 },
    { x: 10, y: 0, accuracy: 300 }, // 进楼切基站，飘到几百米
    { x: 20, y: 0, accuracy: 12 },
  ];
  const { kept, dropped } = filterByAccuracy(pts, 50);
  assert.equal(kept.length, 2);
  assert.deepEqual(dropped, [1]);
});
test('过滤阈值必须是正数（不允许写死的非法值）', () => {
  assert.throws(() => filterByAccuracy([], 0));
  assert.throws(() => filterByAccuracy([], -1));
});

// ---- 速度异常：同时看距离和时间，骑行不能被误判 ----
test('正常骑行不被距离突变误判', () => {
  // 18km/h = 5m/s，每 10s 前进 50m
  const pts = Array.from({ length: 6 }, (_, i) => ({ x: i * 50, y: 0, accuracy: 10, t: i * 10000 }));
  const { anomalies } = filterBySpeed(pts, 15); // 合理上限 15m/s（54km/h 电动车）
  assert.equal(anomalies.length, 0);
});
test('只看距离会误判的场景：500m 瞬移按速度才算异常', () => {
  const pts = [
    { x: 0, y: 0, accuracy: 10, t: 0 },
    { x: 500, y: 0, accuracy: 10, t: 10000 }, // 50m/s，远超上限
  ];
  const { anomalies, kept } = filterBySpeed(pts, 15);
  assert.equal(anomalies.length, 1);
  assert.equal(kept.length, 1); // 瞬移点被丢，保留首点
});
test('连续飞点不会互相洗白：以上一个保留点为基准', () => {
  const pts = [
    { x: 0, y: 0, accuracy: 10, t: 0 },
    { x: 400, y: 0, accuracy: 10, t: 1000 },
    { x: 800, y: 0, accuracy: 10, t: 2000 }, // 相邻间距虽固定，但相对真实位置仍是飞点
  ];
  const { anomalies } = filterBySpeed(pts, 15);
  assert.equal(anomalies.length, 2);
});
test('同时间戳位置变化判为异常，位置不变不算', () => {
  const move = filterBySpeed([{ x: 0, y: 0, accuracy: 10, t: 0 }, { x: 5, y: 0, accuracy: 10, t: 0 }], 15);
  const still = filterBySpeed([{ x: 0, y: 0, accuracy: 10, t: 0 }, { x: 0, y: 0, accuracy: 10, t: 0 }], 15);
  assert.equal(move.anomalies.length, 1);
  assert.equal(still.anomalies.length, 0);
});

// ---- 抽稀 vs 滤波两种平滑对照 ----
test('抽稀丢点：点数变少、保留的都是原始点', () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ x: i, y: 0, accuracy: 10 }));
  const out = decimate(pts, 3);
  assert.ok(out.length < pts.length);
  assert.ok(out.every((p) => pts.includes(p)));
});
test('滤波改点：点数不变、值是按精度加权算出来的', () => {
  const pts = [
    { x: 0, y: 0, accuracy: 10 },
    { x: 100, y: 0, accuracy: 100 }, // 精度差，权重低
    { x: 20, y: 0, accuracy: 10 },
  ];
  const out = smoothFilter(pts, 3);
  assert.equal(out.length, 3);
  // 中间点被两侧高精度点拉回，远不到 100
  assert.ok(out[1].x < 60);
});
test('滤波结果确定：同样输入重放两次完全一致', () => {
  const pts = Array.from({ length: 7 }, (_, i) => ({ x: i * 3 + (i % 2 ? 4 : -4), y: i, accuracy: 10 + i }));
  assert.deepEqual(smoothFilter(pts, 3), smoothFilter(pts, 3));
});
test('两种方案各算误差与点数并据此排序', () => {
  const pts = Array.from({ length: 20 }, (_, i) => ({ x: i * 5, y: (i % 2 ? 6 : -6), accuracy: 15 }));
  const a = decimate(pts, simplifyThreshold(pts));
  const b = smoothFilter(pts, 3);
  const result = chooseMethod(pts, [
    { name: '抽稀', points: a },
    { name: '滤波', points: b },
  ]);
  assert.ok(result.scored.every((s) => Number.isFinite(s.metrics.error) && s.metrics.points > 0));
  assert.ok(['抽稀', '滤波'].includes(result.best));
  // 误差在两成以内时取点数少的
  const [first, second] = result.scored;
  const closeEnough = Math.abs(first.metrics.error - second.metrics.error)
    <= 0.2 * Math.max(first.metrics.error, second.metrics.error);
  if (closeEnough) assert.ok(first.metrics.points <= second.metrics.points);
});
test('空输出的误差记为无穷大，排序时排最后', () => {
  assert.equal(evaluate([{ x: 0, y: 0 }], []).error, Infinity);
});

// ---- 端到端：三个数都由物理量定出，且可重放 ----
test('整条轨迹重放两次给出同样输出', () => {
  const raw = Array.from({ length: 40 }, (_, i) => ({
    x: i * 5,
    y: (i % 2 ? 7 : -7) + (i === 20 ? 400 : 0), // 第 20 点室内飞点
    accuracy: i === 20 ? 250 : 12 + (i % 5) * 2,
    t: i * 2000,
  }));
  const cfg = { maxAcceptableError: 50, maxSpeed: 15 };
  const r1 = processTrack(raw, cfg);
  const r2 = processTrack(raw, cfg);
  assert.deepEqual(r1, r2);
  assert.ok(r1.droppedAccuracy.includes(20));
  assert.ok(r1.points.length < raw.length);
});
test('三个阈值缺一不可：非法业务参数直接报错', () => {
  assert.throws(() => processTrack([], { maxAcceptableError: 0, maxSpeed: 15 }));
  assert.throws(() => processTrack([], { maxAcceptableError: 50, maxSpeed: 0 }));
});
test('抽稀阈值默认由精度自动定出，且落在两倍中位数的两成内', () => {
  const raw = Array.from({ length: 10 }, (_, i) => ({ x: i * 2, y: 0, accuracy: 18, t: i * 1000 }));
  const r = processTrack(raw, { maxAcceptableError: 50, maxSpeed: 15 });
  assert.ok(Math.abs(r.threshold - 36) / 36 <= 0.2);
});

// ---- 坐标系：随机抖动 vs 系统性偏移 ----
test('随机抖动判定为同一坐标系', () => {
  const refs = Array.from({ length: 20 }, (_, i) => ({ x: i * 10, y: 0 }));
  const observed = refs.map((p, i) => ({ ...p, y: (i % 2 ? 5 : -5) }));
  const r = detectCrs(observed, refs);
  assert.equal(r.same, true);
  assert.equal(r.systematic, false);
});
test('整条轨迹偏向一侧判定为坐标系混用', () => {
  const refs = Array.from({ length: 20 }, (_, i) => ({ x: i * 10, y: 0 }));
  const observed = refs.map((p) => ({ x: p.x + 300, y: p.y + 100 })); // 系统性偏移，方向一致
  const r = detectCrs(observed, refs);
  assert.equal(r.same, false);
  assert.equal(r.systematic, true);
  assert.ok(r.medianOffset > 100);
});

// ---- GCJ-02 / WGS-84 转换 ----
test('国内两套坐标系偏移在几百米量级', () => {
  const [dLon, dLat] = gcjDelta(116.4, 39.9); // 北京
  const offsetMeters = pointDistance({ lon: 116.4, lat: 39.9 }, { lon: 116.4 + dLon, lat: 39.9 + dLat });
  assert.ok(offsetMeters > 100 && offsetMeters < 1000);
});
test('国境外不做偏移', () => {
  assert.deepEqual(gcjDelta(-74, 40.7), [0, 0]); // 纽约
});
test('GCJ 与 WGS 往返转换收敛到亚米级', () => {
  const [gLon, gLat] = wgsToGcj(116.4, 39.9);
  const [wLon, wLat] = gcjToWgs(gLon, gLat);
  assert.ok(Math.abs(wLon - 116.4) < 1e-6);
  assert.ok(Math.abs(wLat - 39.9) < 1e-6);
});
test('unifyCrs 把设备 GCJ 点统一到 WGS 且可重放', () => {
  const pts = [{ lon: 116.4, lat: 39.9, accuracy: 10, t: 0 }];
  const a = unifyCrs(pts, true);
  const b = unifyCrs(pts, true);
  assert.deepEqual(a, b);
  assert.ok(a[0].lon < 116.4); // 减去 GCJ 偏移
  assert.deepEqual(unifyCrs([{ x: 1, y: 2 }], true), [{ x: 1, y: 2 }]); // 平面点原样返回
});

// ---- 距离：经纬度 haversine 与平面欧氏 ----
test('赤道上 0.01 度经度约 1113 米', () => {
  const d = pointDistance({ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 });
  assert.ok(Math.abs(d - 1113.2) < 2);
});
test('平面坐标走欧氏距离', () => {
  assert.equal(pointDistance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
});
