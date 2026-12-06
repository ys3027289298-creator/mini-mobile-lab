
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalize, bearing, signedDelta, headingError, smooth, alphaForTau, TAU, smoothHeading,
  createDeclinationTable, declination, correctHeading, calibrate, applyCalibration,
  magneticHeading, fieldVariance, shouldCalibrate, isStatic, updateHeading,
} from '../src/compass.mjs';

test('负角度归一到正', () => {
  assert.equal(normalize(-10), 350);
});
test('超过一圈取余', () => {
  assert.equal(normalize(370), 10);
});
test('零度是北', () => {
  assert.equal(bearing(0), 'N');
});
test('九十度是东', () => {
  assert.equal(bearing(90), 'E');
});
test('四十五度是东北', () => {
  assert.equal(bearing(45), 'NE');
});
test('接近三百六仍是北', () => {
  assert.equal(bearing(359), 'N');
});

test('方位差跨零点走近路', () => {
  assert.equal(signedDelta(10, 350), 20);
  assert.equal(signedDelta(350, 10), -20);
});
test('偏差是实际减读到', () => {
  assert.equal(headingError(90, 85), 5);
  assert.equal(headingError(5, 355), 10);
});

test('平滑向目标靠近', () => {
  const r = smooth(0, 100, { alpha: 0.5 });
  assert.equal(r, 50);
});
test('跨零点走近路', () => {
  const r = smooth(350, 10, { alpha: 0.5 });
  assert.equal(r, 0);
});
test('不跨零点正常插值', () => {
  assert.equal(smooth(10, 20, { alpha: 1 }), 20);
});

test('时间常数越大 alpha 越小', () => {
  assert.ok(alphaForTau(2000, 20) < alphaForTau(300, 20));
});
test('非法参数返回 -1', () => {
  assert.equal(alphaForTau(0, 20), -1);
});
test('驾车比步行跟手', () => {
  assert.ok(TAU.driving < TAU.walking);
  const walk = smoothHeading(0, 90, { mode: 'walking', dtMs: 20 });
  const drive = smoothHeading(0, 90, { mode: 'driving', dtMs: 20 });
  assert.ok(drive > walk);
});
test('未知场景退回步行', () => {
  const r = smoothHeading(0, 90, { mode: 'swimming', dtMs: 20 });
  assert.ok(r > 0 && r < 90);
});

test('偏角校正', () => {
  assert.equal(declination(10, 5), 15);
});
test('校正后归一到圈内', () => {
  assert.equal(declination(355, 10), 5);
});
test('西偏角减方向', () => {
  assert.equal(declination(10, -12), 358);
});

// 1 度网格的四节点小表，板块中纬度大约 -10 度偏角
const table = createDeclinationTable({
  stepDeg: 1,
  epoch: 2025,
  nodes: [
    { lat: 30, lng: 120, deg: -8, driftPerYear: 0.1 },
    { lat: 31, lng: 120, deg: -10, driftPerYear: 0.1 },
    { lat: 30, lng: 121, deg: -12, driftPerYear: 0.1 },
    { lat: 31, lng: 121, deg: -14, driftPerYear: 0.1 },
  ],
});
test('节点上取到该点偏角', () => {
  assert.equal(table.lookup(30, 120).deg, -8);
});
test('节点之间双线性插值', () => {
  assert.equal(table.lookup(30.5, 120.5).deg, -11);
});
test('年份不同偏角随时间漂移', () => {
  assert.equal(table.lookup(31, 120, 2030).driftPerYear, 0.1);
  assert.equal(table.lookup(31, 120, 2030).deg, -9.5);
});
test('表外明确无覆盖', () => {
  assert.equal(table.lookup(50, 10).available, false);
});
test('查表校正不给假方向', () => {
  const bad = correctHeading(80, table, 50, 10);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'no_coverage');
});
test('查表校正后的真北方向', () => {
  // 磁北 20 度、当地偏角 -10 度，真北应为 10 度
  const r = correctHeading(20, table, 31, 120);
  assert.equal(r.ok, true);
  assert.equal(r.heading, 10);
});

// 松手画 8 字一圈：圆心 (5, -3)，半径 (2, 3)
function figureEight(n = 12) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    out.push({ x: 5 + 2 * Math.cos(a), y: -3 + 3 * Math.sin(a), z: 0 });
  }
  return out;
}
test('八字校准求硬铁偏移', () => {
  const cal = calibrate(figureEight());
  assert.equal(cal.offset.x, 5);
  assert.equal(cal.offset.y, -3);
});
test('软铁比例把两轴半径拉齐', () => {
  // 短轴要放大、长轴要缩小，两者都朝均值靠
  const cal = calibrate(figureEight());
  assert.ok(cal.scale.x > 1 && cal.scale.y < 1);
});
test('八字没画全不给参数', () => {
  assert.equal(calibrate([{ x: 1, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }]), null);
});
test('样本太少不给参数', () => {
  assert.equal(calibrate([{ x: 1, y: 2 }, { x: 3, y: 4 }]), null);
});
test('校准后的方向不随铁磁偏移转', () => {
  const cal = calibrate(figureEight());
  // θ=0 处原始读数是 (7, -3)，直接算出来偏了 23 度；校准后回到正北 0 度
  const raw = { x: 7, y: -3, z: 0 };
  assert.equal(Math.round(magneticHeading(raw)), 337);
  assert.equal(Math.round(magneticHeading(raw, cal)), 0);
  // θ=90 处校准后是正东
  assert.equal(Math.round(magneticHeading({ x: 5, y: 0, z: 0 }, cal)), 90);
});
test('同一段数据重放两次结果一致', () => {
  const a = calibrate(figureEight());
  const b = calibrate(figureEight());
  assert.deepEqual(a, b);
  const s = { x: 7, y: 6, z: 0 };
  assert.equal(magneticHeading(s, a), magneticHeading(s, b));
});
test('未校准按原始读数', () => {
  assert.equal(magneticHeading({ x: 0, y: 1, z: 0 }), 90);
});

test('稳定读数方差小', () => {
  const r = Array.from({ length: 10 }, () => ({ x: 1, y: 0, z: 0 }));
  assert.equal(fieldVariance(r), 0);
});
test('噪声大时方差超阈值触发校准', () => {
  const noisy = [{ x: 5, y: 0 }, { x: 1, y: 0 }, { x: 9, y: 0 }];
  assert.deepEqual(shouldCalibrate({ samples: noisy }).reasons, ['variance']);
});
test('精度掉到干扰也触发校准', () => {
  assert.deepEqual(shouldCalibrate({ accuracy: 1 }).reasons, ['interference']);
});
test('环境正常不打扰用户', () => {
  const stable = Array.from({ length: 10 }, () => ({ x: 1, y: 0, z: 0 }));
  assert.equal(shouldCalibrate({ samples: stable, accuracy: 3 }).needed, false);
});
test('校准提示是画八字', () => {
  assert.equal(shouldCalibrate({ accuracy: 0 }).prompt, 'figure_eight');
});

const still = [
  { t: 0, x: 0, y: 0, z: 1 },
  { t: 300, x: 0, y: 0, z: 1 },
  { t: 600, x: 0, y: 0, z: 1 },
];
test('加速度长时间不变判静止', () => {
  assert.equal(isStatic(still, { minMs: 500 }), true);
});
test('时间不够不算静止', () => {
  assert.equal(isStatic(still, { minMs: 1000 }), false);
});
test('有明显加速度变化不算静止', () => {
  assert.equal(isStatic([...still, { t: 900, x: 0.8, y: 0, z: 1 }], { minMs: 500 }), false);
});
test('静止时保持上一次方向', () => {
  assert.equal(updateHeading(350, 10, { still: true }), 350);
});
test('首次没有旧值时取测量值', () => {
  assert.equal(updateHeading(null, 123), 123);
});
test('运动时向测量值靠近', () => {
  const r = updateHeading(0, 90, { still: false, mode: 'driving', dtMs: 20 });
  assert.ok(r > 0 && r < 90);
});
