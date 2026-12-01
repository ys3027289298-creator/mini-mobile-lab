
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyGestureEvents,
  createTouchGesture,
  arbitrateAxis,
  axisRatio,
  calibrateDirection,
  misjudgmentUpperBound,
  mulberry32,
  CALIBRATED_RATIO_THRESHOLD,
  CALIBRATED_MIN_DISPLACEMENT,
  DIRECTION_CALIBRATION,
} from '../src/gesture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const calibrationJson = JSON.parse(
  readFileSync(join(HERE, '..', 'src', 'direction-calibration.json'), 'utf8'),
);

// 一组带时间戳的事件构造器，方便写重放用例。
const ev = (type, x, y, t) => ({ type, x, y, t });

test('导出的两个标定常数与 direction-calibration.json 完全一致', () => {
  assert.equal(CALIBRATED_RATIO_THRESHOLD, calibrationJson.constants.ratioThreshold);
  assert.equal(CALIBRATED_MIN_DISPLACEMENT, calibrationJson.constants.minDisplacement);
  assert.equal(DIRECTION_CALIBRATION.constants.ratioThreshold, CALIBRATED_RATIO_THRESHOLD);
  assert.equal(DIRECTION_CALIBRATION.constants.minDisplacement, CALIBRATED_MIN_DISPLACEMENT);
});

test('标定是确定性的：同种子两次结果深相等，默认标定与模块导出同源', () => {
  const a = calibrateDirection({ seed: 12345 });
  const b = calibrateDirection({ seed: 12345 });
  assert.deepEqual(a, b);
  assert.deepEqual(calibrateDirection(), DIRECTION_CALIBRATION);
  // PRNG 本身也确定。
  const r1 = mulberry32(99);
  const r2 = mulberry32(99);
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()]);
});

test('交叉点落在候选网格内，且交叉处两条误判率相等、误差不大', () => {
  const c = DIRECTION_CALIBRATION.crossing;
  assert.ok(c.ratio >= 0.5 && c.ratio <= 2.5);
  assert.ok(c.interpolated === true);
  assert.ok(Math.abs(c.horizontalError - c.verticalError) < 1e-9);
  assert.ok(c.errorRate < 0.1, `交叉误差过高: ${c.errorRate}`);
  // 标定 JSON 里的留出验证也应是可用的分类器。
  assert.ok(calibrationJson.heldOutValidation.horizontalMisjudgmentRate < 0.1);
  assert.ok(calibrationJson.heldOutValidation.verticalMisjudgmentRate < 0.1);
});

test('误判率上界 ≈ 1/样本数，样本够了才压得下去', () => {
  assert.equal(misjudgmentUpperBound(100), 0.01);
  assert.equal(misjudgmentUpperBound(20), 0.05);
  assert.equal(misjudgmentUpperBound(0), Infinity);
  assert.equal(calibrationJson.misjudgmentBound.sufficient, true);
  assert.ok(calibrationJson.misjudgmentBound.bound <= calibrationJson.misjudgmentBound.targetBound);
});

test('项高归一：同一条斜向手势在矮项(48)与高项(240)上判定一致', () => {
  // q = 48/50 = 0.96，落在标定 R*=0.904 与旧的 1.0 之间：
  // 旧规则 |dx|>=|dy| 会判纵向，标定比值规则判横向——且与项高无关。
  const R = CALIBRATED_RATIO_THRESHOLD;
  const dy = 50;
  const dx = Math.round(dy * (R + 1) / 2);
  const events = [
    ev('down', 100, 100, 0),
    ev('move', 100 - dx * 0.5, 100 + dy * 0.5, 20),
    ev('move', 100 - dx, 100 + dy, 40),
    ev('up', 100 - dx, 100 + dy, 60),
  ];
  const short = classifyGestureEvents(events, { itemHeight: 48 });
  const tall = classifyGestureEvents(events, { itemHeight: 240 });
  assert.equal(short.type, 'swipe');
  assert.equal(short.axis, 'horizontal');
  assert.equal(short.dir, 'left');
  assert.equal(tall.type, 'swipe');
  assert.equal(tall.axis, 'horizontal');
  assert.equal(tall.dir, 'left');
  assert.equal(short.ratio, tall.ratio);
  // 归一化坐标随项高变化，但比值不变。
  const a48 = arbitrateAxis({ dx: -dx, dy, itemHeight: 48 });
  const a240 = arbitrateAxis({ dx: -dx, dy, itemHeight: 240 });
  assert.equal(a48.ratio, a240.ratio);
  assert.notEqual(a48.nx, a240.nx);
  assert.equal(calibrationJson.heightStrata.length, 3);
  assert.ok(calibrationJson.stratumCrossingSpread < 0.2, '分层交叉点应接近');
});

test('同一手势重放两次给出逐字段相同的判定', () => {
  const events = [
    ev('down', 10, 20, 0),
    ev('move', 8, 21, 8),
    ev('move', 5, 24, 16),
    ev('move', 0, 30, 24),
    ev('up', -2, 33, 40),
  ];
  assert.deepEqual(classifyGestureEvents(events), classifyGestureEvents(events));
  const t1 = createTouchGesture();
  const t2 = createTouchGesture();
  t1.down(10, 20, 0); t2.down(10, 20, 0);
  for (const e of events.slice(1, -1)) { t1.move(e.x, e.y, e.t); t2.move(e.x, e.y, e.t); }
  assert.deepEqual(t1.up(-2, 33, 40), t2.up(-2, 33, 40));
});

test('快速滑动：up 抬起点与最后 move 相差很远时，用最后一个 move 点', () => {
  const events = [
    ev('down', 100, 200, 0),
    ev('move', 92, 201, 12),
    ev('move', 80, 199, 24),
    ev('move', 64, 197, 36),
    ev('move', 46, 196, 48), // 最后一个移动点
    ev('up', -500, 900, 60), // 采样不足导致的失真抬起点
  ];
  const r = classifyGestureEvents(events);
  assert.equal(r.usedLastMove, true);
  assert.deepEqual(r.terminal, { x: 46, y: 196, t: 48 });
  // 位移相对起点按最后 move 计算：46-100=-54，而不是按 up 的 -600。
  assert.equal(r.dx, -54);
  assert.equal(r.dy, -4);
  assert.equal(r.axis, 'horizontal');
  assert.equal(r.dir, 'left');
  // 速度也只取最后三个 move：(46-80)/(48-24) ≈ -1.417 px/ms。
  assert.ok(Math.abs(r.velocity.vx - (-34 / 24)) < 1e-9);
  // 若错误使用抬起点，会得到 -600；这里显式锁死正确口径。
  assert.notEqual(r.dx, -500 - 100);
});

test('全程没有 move 时回退使用 up 点', () => {
  const r = classifyGestureEvents([ev('down', 0, 0, 0), ev('up', 30, 0, 50)]);
  assert.equal(r.usedLastMove, false);
  assert.equal(r.dx, 30);
  assert.equal(r.axis, 'horizontal');
  assert.equal(r.dir, 'right');
});

test('cancel 事件判定为 cancel', () => {
  const r = classifyGestureEvents([
    ev('down', 0, 0, 0), ev('move', -40, 5, 20), ev('cancel', -40, 5, 30),
  ]);
  assert.equal(r.type, 'cancel');
});

test('比值判据与最小位移闸门（显式阈值，不依赖标定值）', () => {
  assert.equal(arbitrateAxis({ dx: 80, dy: 40, ratioThreshold: 1, minDistance: 10 }).axis, 'horizontal');
  assert.equal(arbitrateAxis({ dx: 40, dy: 80, ratioThreshold: 1, minDistance: 10 }).axis, 'vertical');
  // q 恰好等于阈值时归横向（确定性的 tie-break）。
  assert.equal(arbitrateAxis({ dx: 50, dy: 50, ratioThreshold: 1, minDistance: 10 }).axis, 'horizontal');
  // 位移不足：即使比值极端也不锁方向。
  assert.equal(arbitrateAxis({ dx: 2, dy: 0, minDistance: 19 }).axis, 'none');
  assert.equal(arbitrateAxis({ dx: 200, dy: 0, minDistance: 19 }).axis, 'horizontal');
  // dy=0 的纯水平比值为 Infinity。
  assert.equal(axisRatio(10, 0), Number.POSITIVE_INFINITY);
  assert.equal(axisRatio(0, 0), 0);
});

test('跟踪器方向锁一次性生效：先判纵向后不再翻成横向', () => {
  const g = createTouchGesture();
  g.down(0, 0, 0);
  assert.equal(g.move(1, 1, 5).axis, 'pending'); // 位移未过 D*
  const locked = g.move(0, 40, 20); // q=0 -> 纵向锁
  assert.equal(locked.axis, 'vertical');
  assert.equal(locked.locked, true);
  const later = g.move(-90, 42, 40); // 末尾横移也不翻案
  assert.equal(later.axis, 'vertical');
  const up = g.up(-90, 42, 60);
  assert.equal(up.axis, 'vertical');
  assert.equal(up.type, 'scroll');
  assert.equal(up.locked, true);
});

test('跟踪器横向左滑锁存并给出 swipe-left', () => {
  const g = createTouchGesture();
  g.down(100, 100, 0);
  const s1 = g.move(78, 102, 10); // dx=-22，刚过 D*
  assert.equal(s1.axis, 'horizontal');
  assert.equal(s1.dir, 'left');
  g.move(40, 110, 30);
  const r = g.up(40, 110, 50);
  assert.equal(r.type, 'swipe');
  assert.equal(r.dir, 'left');
  assert.equal(r.dx, -60); // 终点=最后 move(40,110)
});

test('cancel 后状态清空，up 返回 null', () => {
  const g = createTouchGesture();
  g.down(0, 0, 0);
  g.move(-30, 0, 10);
  assert.equal(g.cancel().type, 'cancel');
  assert.equal(g.active, false);
  assert.equal(g.up(-30, 0, 20), null);
  assert.equal(createTouchGesture().up(1, 1, 0), null);
});

test('DOM 风格事件类型（touchstart/touchmove/touchend）可解析', () => {
  const r = classifyGestureEvents([
    { type: 'touchstart', x: 0, y: 0, t: 0 },
    { type: 'touchmove', x: -50, y: 8, t: 16 },
    { type: 'touchend', x: -999, y: 999, t: 32 },
  ]);
  assert.equal(r.axis, 'horizontal');
  assert.equal(r.dir, 'left');
  assert.equal(r.dx, -50); // 最后 move，不是 touchend
});
