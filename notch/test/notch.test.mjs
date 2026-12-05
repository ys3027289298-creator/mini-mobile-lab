
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  insets, usable, withinSafe, createDebounce,
  ROTATION_ANIMATION_MS, ROTATION_DIRECTION,
  normalizeInsets, rotateInsets,
  SCREEN_SHAPE, classifyScreenShape, isCutoutDevice, hasPositiveInset,
  combineBottomInset, withKeyboardInset, resolveMargins, usableArea,
  pointInSafe, isTapInSafe, constrainRectToSafe,
  AVOIDANCE_STRATEGY, strategyMetrics, compareAvoidanceStrategies, chooseAvoidanceStrategy,
  withinTolerance, rotationDebounceWaitMs, createBurstState, stepBurst, settleBurst,
  createRotationDebouncer, replayRotation,
} from '../src/notch.mjs';

test('竖屏保持原值', () => {
  assert.deepEqual(insets({ top: 44, bottom: 34 }), { top: 44, right: 0, bottom: 34, left: 0 });
});
test('横屏顶部取两侧较大者', () => {
  const r = insets({ top: 44, left: 30 }, 'landscape');
  assert.equal(r.top, 44);
});
test('横屏左右互换', () => {
  const r = insets({ right: 20, bottom: 34 }, 'landscape');
  assert.equal(r.right, 34);
});
test('缺字段补零', () => {
  assert.deepEqual(insets({}), { top: 0, right: 0, bottom: 0, left: 0 });
});
test('可用宽度减去左右', () => {
  assert.equal(usable({ width: 400, height: 800 }, { left: 20, right: 20, top: 0, bottom: 0 }).width, 360);
});
test('可用高度减去上下', () => {
  assert.equal(usable({ width: 400, height: 800 }, { left: 0, right: 0, top: 44, bottom: 34 }).height, 722);
});
test('完全在安全区内', () => {
  const inset = { top: 44, right: 0, bottom: 34, left: 0 };
  assert.equal(withinSafe({ x: 0, y: 50, width: 100, height: 100 }, inset, { width: 400, height: 800 }), true);
});
test('压到顶部安全区', () => {
  const inset = { top: 44, right: 0, bottom: 34, left: 0 };
  assert.equal(withinSafe({ x: 0, y: 10, width: 100, height: 100 }, inset, { width: 400, height: 800 }), false);
});
test('超出底部', () => {
  const inset = { top: 0, right: 0, bottom: 34, left: 0 };
  assert.equal(withinSafe({ x: 0, y: 700, width: 100, height: 100 }, inset, { width: 400, height: 800 }), false);
});
test('首次立即生效', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  assert.equal(d.push(1).applied, true);
});
test('间隔内被防抖', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d.push(1);
  t = 10;
  assert.equal(d.push(2).applied, false);
  assert.equal(d.flush(), 2);
});

// ============================================================================
// 横屏刘海安全区：方向换算、重读时机与防抖、异形屏判定、键盘合并、
// 点击守卫、两种布局策略对照、两成容差与确定性重放。
//  canonical 机型数据：竖屏 top=44（刘海）、bottom=34（Home 指示条）；
//  横屏视口 812x375，刘海在左（本题被切字幕的场景）。
// ============================================================================
const LANDSCAPE_VIEW = { width: 812, height: 375 };
const PORTRAIT_INSETS = { top: 44, bottom: 34 };
const NOTCH_LEFT_MARGINS = { top: 0, right: 34, bottom: 0, left: 44 };

// ---- 结论一：方向换算，横屏左右等于竖屏上下 ----
test('rotateInsets 竖屏原样返回归一四边', () => {
  assert.deepEqual(rotateInsets(PORTRAIT_INSETS, 'portrait'), { top: 44, right: 0, bottom: 34, left: 0 });
});
test('横屏 notch-left：左=竖屏 top 44、右=竖屏 bottom 34', () => {
  const r = rotateInsets(PORTRAIT_INSETS, 'landscape');
  assert.deepEqual(r, NOTCH_LEFT_MARGINS);
  assert.equal(r.left, 44); // 字幕被切的那一侧，必须让出刘海厚度
});
test('横屏 notch-right：反方向左右互换', () => {
  const r = rotateInsets(PORTRAIT_INSETS, 'landscape', { direction: ROTATION_DIRECTION.NOTCH_RIGHT });
  assert.deepEqual(r, { top: 0, right: 44, bottom: 0, left: 34 });
});
test('横屏上下对应竖屏左右，四个方向都不能只读一个值', () => {
  const r = rotateInsets({ top: 44, bottom: 34, left: 12, right: 18 }, 'landscape');
  assert.deepEqual(r, { top: 18, right: 34, bottom: 12, left: 44 });
});
test('缺字段补零、负值夹零', () => {
  assert.deepEqual(rotateInsets({ top: -5, left: undefined }, 'portrait'), { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(normalizeInsets({ top: 'x', bottom: null }), { top: 0, right: 0, bottom: 0, left: 0 });
});
test('方向换算结论与参考值误差两成内', () => {
  const got = rotateInsets({ top: 44 }, 'landscape').left;
  assert.equal(withinTolerance(got, 44), true);
  assert.equal(withinTolerance(40, 44), true);  // 偏差约 9%
  assert.equal(withinTolerance(30, 44), false); // 偏差约 32%
});

// ---- 结论二：重读时机；防抖窗口由转屏动画时长定 ----
test('防抖窗口默认等于转屏动画时长 300ms', () => {
  assert.equal(ROTATION_ANIMATION_MS, 300);
  assert.equal(rotationDebounceWaitMs(), 300);
  assert.equal(rotationDebounceWaitMs({ animationMs: 260 }), 260);
  assert.equal(rotationDebounceWaitMs({ animationMs: 0 }), 300); // 非法值回退
});
test('转屏期间连续上报：窗口内合并，结束时只落最后一帧', () => {
  const events = [
    { t: 0, insets: { top: 44, bottom: 34 } },
    { t: 60, insets: { top: 40, bottom: 30 } },
    { t: 120, insets: { top: 30, bottom: 24 } },
    { t: 180, insets: { top: 18, bottom: 16 } },
    { t: 240, insets: { top: 6, bottom: 6 } },
    { t: 300, insets: PORTRAIT_INSETS },
  ];
  const opts = { view: LANDSCAPE_VIEW, device: { model: 'iPhone10,3' }, animationMs: 300 };
  const r = replayRotation(events, opts);
  assert.equal(r.applications.length, 1);          // 中间帧不触发重排，不闪
  assert.equal(r.applications[0].at, 300);        // 结算点对齐动画结束
  assert.deepEqual(r.finalMargins.margins, NOTCH_LEFT_MARGINS);
  assert.equal(r.finalMargins.shape, SCREEN_SHAPE.NOTCH);
});
test('防抖短于动画会提前结算中间帧：多次重排且首帧不是最终边距', () => {
  const events = [
    { t: 0, insets: { top: 44, bottom: 34 } },
    { t: 60, insets: { top: 40, bottom: 30 } },
    { t: 120, insets: { top: 30, bottom: 24 } },
    { t: 180, insets: { top: 18, bottom: 16 } },
    { t: 240, insets: { top: 6, bottom: 6 } },
    { t: 300, insets: PORTRAIT_INSETS },
  ];
  const r = replayRotation(events, { view: LANDSCAPE_VIEW, animationMs: 80 });
  assert.equal(r.applications.length, 2);         // 80ms 窗口在动画中途就结算一次
  assert.equal(r.applications[0].at, 80);
  assert.equal(r.applications[0].margins.margins.left, 30); // 用了 t=120 的中间态
  assert.equal(r.applications[1].margins.margins.left, 44); // 最后一帧仍要再排一次
});
test('同一次转屏重放两次给出完全相同的边距', () => {
  const events = [
    { t: 0, insets: PORTRAIT_INSETS },
    { t: 100, insets: { top: 38, bottom: 30 } },
    { t: 200, insets: { top: 12, bottom: 10 } },
    { t: 300, insets: PORTRAIT_INSETS },
  ];
  const opts = { view: LANDSCAPE_VIEW, device: { screenShape: 'notch' } };
  const a = replayRotation(events, opts);
  const b = replayRotation(events, opts);
  assert.deepEqual(a, b);
  assert.deepEqual(a.finalMargins.margins, NOTCH_LEFT_MARGINS);
});
test('全屏隐藏状态栏后的变化作为新 burst 被重新读取并结算', () => {
  const events = [
    { t: 0, insets: PORTRAIT_INSETS },
    { t: 150, insets: { top: 20, bottom: 20 } },
    { t: 300, insets: PORTRAIT_INSETS },       // 转屏结束：left 44
    { t: 400, insets: { top: 0, bottom: 34 } }, // 进入全屏，系统隐藏状态栏后新上报
  ];
  const r = replayRotation(events, { view: LANDSCAPE_VIEW, animationMs: 300 });
  assert.equal(r.applications.length, 2);
  assert.deepEqual(r.applications[0].margins.margins, NOTCH_LEFT_MARGINS);
  assert.equal(r.applications[1].at, 700);
  assert.deepEqual(r.applications[1].margins.margins, { top: 0, right: 34, bottom: 0, left: 0 });
});
test('空事件序列返回零边距', () => {
  const r = replayRotation([], { view: { width: 100, height: 100 } });
  assert.equal(r.applications.length, 0);
  assert.deepEqual(r.finalMargins.margins, { top: 0, right: 0, bottom: 0, left: 0 });
});
test('转屏防抖器注入假时钟：到点才结算最后一帧', () => {
  let t = 0;
  const d = createRotationDebouncer({ animationMs: 300, now: () => t });
  assert.equal(d.push('a', 0).applied, false);
  assert.equal(d.push('b', 100).applied, false);
  const last = d.push('c', 300);
  assert.equal(last.applied, true);
  assert.equal(last.value, 'c');
  assert.equal(last.at, 300);
});
test('tick 在窗口终点结算、flush 立即结算待处理帧', () => {
  const d1 = createRotationDebouncer({ animationMs: 300 });
  d1.push('a', 0);
  d1.push('b', 100);
  assert.equal(d1.tick(299).applied, false);
  const ticked = d1.tick(300);
  assert.equal(ticked.applied, true);
  assert.equal(ticked.value, 'b');
  assert.equal(ticked.at, 300);

  const d2 = createRotationDebouncer({ animationMs: 300 });
  d2.push('a', 0);
  const flushed = d2.flush();
  assert.equal(flushed.applied, true);
  assert.equal(flushed.value, 'a');
  assert.equal(flushed.at, 300);
  assert.equal(d2.flush().applied, false);
});
test('burst 状态机对非法时间戳抛错、空结算为 no-op', () => {
  assert.throws(() => stepBurst(createBurstState(), { value: 1 }), /有限时间戳/);
  assert.equal(settleBurst(createBurstState()).settled, null);
});

// ---- 结论三：异形屏按设备形状判定，不按安全区 > 0 ----
test('显式 regular 档案的老设备带状态栏 inset 仍判规整', () => {
  assert.equal(classifyScreenShape({ screenShape: 'regular' }), SCREEN_SHAPE.REGULAR);
  assert.equal(isCutoutDevice({ screenShape: 'regular' }), false);
  // 旧判法会把 top:20 的系统状态栏 inset 误当成刘海
  assert.equal(hasPositiveInset({ top: 20 }), true);
});
test('零安全区老设备不被当异形屏，最终边距全零、不加边距', () => {
  const r = resolveMargins({ insets: {}, orientation: 'landscape', device: { screenShape: 'regular' } });
  assert.equal(r.shape, 'regular');
  assert.equal(r.cutout, false);
  assert.deepEqual(r.margins, { top: 0, right: 0, bottom: 0, left: 0 });
});
test('机型表按实际型号认形状：iPhone X 刘海、iPhone SE2 规整', () => {
  assert.equal(classifyScreenShape({ model: 'iPhone10,3' }), SCREEN_SHAPE.NOTCH);
  assert.equal(isCutoutDevice({ model: 'iPhone10,3' }), true);
  assert.equal(classifyScreenShape({ model: 'iPhone12,8' }), SCREEN_SHAPE.REGULAR);
});
test('切孔类型与显式标志映射形状，未知档案不臆断', () => {
  assert.equal(classifyScreenShape({ cutout: { type: 'hole-punch' } }), SCREEN_SHAPE.PUNCH_HOLE);
  assert.equal(classifyScreenShape({ cutout: { type: 'Dynamic Island' } }), SCREEN_SHAPE.DYNAMIC_ISLAND);
  assert.equal(classifyScreenShape({ hasNotch: true }), SCREEN_SHAPE.NOTCH);
  assert.equal(classifyScreenShape({ hasNotch: false }), SCREEN_SHAPE.REGULAR);
  assert.equal(classifyScreenShape({ model: 'UnknownPhone-9' }), SCREEN_SHAPE.UNKNOWN);
  assert.equal(isCutoutDevice({ model: 'UnknownPhone-9' }), false);
});
test('异形判定的数字结论两成内：老设备的刘海额外边距期望为 0', () => {
  const old = resolveMargins({ insets: { top: 20 }, orientation: 'portrait', device: { screenShape: 'regular' } });
  assert.equal(old.margins.top, 20); // 实测状态栏避让保留
  assert.equal(withinTolerance(old.margins.top - 20, 0), true); // 不再叠加刘海固定边距
  assert.equal(withinTolerance(12, 0), false);                  // 旧误判可能多加的 12pt
  const notch = resolveMargins({ insets: PORTRAIT_INSETS, orientation: 'landscape', device: { model: 'iPhone10,3' } });
  assert.equal(withinTolerance(notch.margins.left, 44), true);
});

// ---- 键盘：底部避让取键盘与安全区的较大值 ----
test('combineBottomInset 两者取大', () => {
  assert.equal(combineBottomInset(34, 300), 300);
  assert.equal(combineBottomInset(340, 300), 340);
  assert.equal(combineBottomInset(34, 0), 34);
  assert.equal(combineBottomInset(0, 0), 0);
});
test('withKeyboardInset 只改 bottom，其余三边不变', () => {
  assert.deepEqual(
    withKeyboardInset(NOTCH_LEFT_MARGINS, 300),
    { top: 0, right: 34, bottom: 300, left: 44 },
  );
});
test('resolveMargins 把键盘合并进横屏最终边距', () => {
  const r = resolveMargins({
    view: LANDSCAPE_VIEW,
    insets: PORTRAIT_INSETS,
    orientation: 'landscape',
    device: { model: 'iPhone10,3' },
    keyboardHeight: 300,
  });
  assert.deepEqual(r.margins, { top: 0, right: 34, bottom: 300, left: 44 });
  assert.equal(r.usableWidth, 734);
  assert.equal(r.usableHeight, 75); // 375 - 300
  assert.equal(usableArea(LANDSCAPE_VIEW, r.margins), 734 * 75);
});

// ---- 点击失效反例：切孔带被系统接管，点按无响应 ----
test('切孔带内的点判定为不可安全点击，安全区内可以', () => {
  assert.equal(pointInSafe({ x: 20, y: 200 }, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW), false); // 落在左 44 刘海带
  assert.equal(isTapInSafe({ x: 100, y: 200 }, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW), true);
  assert.equal(pointInSafe({ x: 100 }, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW), false); // 缺坐标
});
test('压到刘海的字幕矩形被夹回安全区且仍满足 withinSafe', () => {
  const sub = { x: 0, y: 340, width: 700, height: 30 };
  const fixed = constrainRectToSafe(sub, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW);
  assert.equal(fixed.x, 44);
  assert.equal(fixed.width, 700);
  assert.equal(withinSafe(fixed, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW), true);
});
test('整条通宽字幕先缩宽再平移进安全框', () => {
  const fixed = constrainRectToSafe({ x: 0, y: 340, width: 812, height: 30 }, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW);
  assert.equal(fixed.width, 734);
  assert.equal(fixed.x, 44);
  assert.equal(withinSafe(fixed, NOTCH_LEFT_MARGINS, LANDSCAPE_VIEW), true);
});

// ---- 两种做法对照：可用面积与实现成本各算一次，按两项排序选择 ----
test('策略指标：缩进面积 275250、成本 1；关键元素面积 304500、成本 3', () => {
  const m = strategyMetrics(LANDSCAPE_VIEW, NOTCH_LEFT_MARGINS, { keyElements: ['subtitle', 'controls'] });
  assert.equal(m[AVOIDANCE_STRATEGY.INDENT_ALL].availableArea, 734 * 375);
  assert.equal(m[AVOIDANCE_STRATEGY.INDENT_ALL].cost, 1);
  assert.equal(m[AVOIDANCE_STRATEGY.KEY_ELEMENTS].availableArea, 812 * 375);
  assert.equal(m[AVOIDANCE_STRATEGY.KEY_ELEMENTS].safeProtectedArea, 734 * 375);
  assert.equal(m[AVOIDANCE_STRATEGY.KEY_ELEMENTS].marginSites, 2);
  assert.equal(m[AVOIDANCE_STRATEGY.KEY_ELEMENTS].cost, 3);
});
test('视频场景（2 个关键元素）选只给关键元素加边距', () => {
  const r = chooseAvoidanceStrategy({
    view: LANDSCAPE_VIEW,
    insets: NOTCH_LEFT_MARGINS,
    keyElements: ['subtitle', 'controls'],
    contentImportance: 'video',
  });
  assert.equal(r.recommended, AVOIDANCE_STRATEGY.KEY_ELEMENTS);
});
test('无参默认就是视频 + 字幕/控件两个关键元素，选 key-elements', () => {
  assert.equal(chooseAvoidanceStrategy().recommended, AVOIDANCE_STRATEGY.KEY_ELEMENTS);
});
test('表单场景整页关键内容选整块缩进', () => {
  const r = chooseAvoidanceStrategy({
    view: LANDSCAPE_VIEW,
    insets: NOTCH_LEFT_MARGINS,
    keyElements: Array.from({ length: 10 }, (_, i) => `field-${i}`),
    contentImportance: 'form',
  });
  assert.equal(r.recommended, AVOIDANCE_STRATEGY.INDENT_ALL);
});
test('关键元素数量超过逐个处理预算时改选整块缩进', () => {
  const r = chooseAvoidanceStrategy({
    view: LANDSCAPE_VIEW,
    insets: NOTCH_LEFT_MARGINS,
    keyElements: [1, 2, 3, 4, 5, 6],
    contentImportance: 'video',
    keyElementBudget: 4,
  });
  assert.equal(r.recommended, AVOIDANCE_STRATEGY.INDENT_ALL);
});
test('排序对两项权重敏感：只看面积选 key-elements，只看成本选 indent-all', () => {
  const areaOnly = compareAvoidanceStrategies(LANDSCAPE_VIEW, NOTCH_LEFT_MARGINS, {
    keyElements: ['subtitle', 'controls'],
    weights: { area: 1, cost: 0 },
  });
  assert.equal(areaOnly.ranked[0].id, AVOIDANCE_STRATEGY.KEY_ELEMENTS);
  const costOnly = compareAvoidanceStrategies(LANDSCAPE_VIEW, NOTCH_LEFT_MARGINS, {
    keyElements: ['subtitle', 'controls'],
    weights: { area: 0, cost: 1 },
  });
  assert.equal(costOnly.ranked[0].id, AVOIDANCE_STRATEGY.INDENT_ALL);
});
test('策略排序同输入稳定，重算两次排名一致', () => {
  const a = compareAvoidanceStrategies(LANDSCAPE_VIEW, NOTCH_LEFT_MARGINS, { keyElements: ['a', 'b'] });
  const b = compareAvoidanceStrategies(LANDSCAPE_VIEW, NOTCH_LEFT_MARGINS, { keyElements: ['a', 'b'] });
  assert.deepEqual(a.ranked.map((r) => r.id), b.ranked.map((r) => r.id));
});

// ---- 两成容差助手本身 ----
test('withinTolerance 边界与零值约定', () => {
  assert.equal(withinTolerance(340, 312), true);
  assert.equal(withinTolerance(400, 312), false);
  assert.equal(withinTolerance(300, 300), true);
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(20, 0), false);
  assert.equal(withinTolerance(Number.NaN, 10), false);
  assert.equal(withinTolerance(10, 10, -1), false);
});
