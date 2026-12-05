// notch 安全区方案的验收脚本：node notch/acceptance.mjs
// 把题目最后的三条量化结论（方向换算、重读时机、异形屏判定，误差两成）
// 与「同一次转屏重放两次给同样边距」逐条跑一遍，带断言；任何一条不过则退出码非 0。
import assert from 'node:assert/strict';
import {
  ROTATION_ANIMATION_MS,
  rotateInsets,
  rotationDebounceWaitMs,
  replayRotation,
  resolveMargins,
  classifyScreenShape,
  isCutoutDevice,
  hasPositiveInset,
  withinTolerance,
  combineBottomInset,
  chooseAvoidanceStrategy,
  constrainRectToSafe,
  withinSafe,
  pointInSafe,
} from './src/notch.mjs';

let checks = 0;
const failures = [];
function check(name, fn) {
  checks += 1;
  try {
    const detail = fn();
    console.log(`  PASS  ${name}${detail ? `  -> ${detail}` : ''}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL  ${name}  ${err.message}`);
  }
}
const num = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(2));

console.log('== 1) 安全区方向换算：横屏左右 = 竖屏上下（刘海在左的视频场景）==');
const portrait = { top: 44, bottom: 34 }; // 竖屏实测：刘海 44、Home 指示条 34
const landscape = rotateInsets(portrait, 'landscape', { direction: 'notch-left' });
console.log('  竖屏规范读数:', JSON.stringify(portrait));
console.log('  换算后横屏边距:', JSON.stringify(landscape));
check('横屏左边距等于竖屏顶部刘海值 44（两成容差）', () => {
  assert.ok(withinTolerance(landscape.left, 44, 0.2));
  assert.equal(landscape.left, 44);
  return `left=${landscape.left}`;
});
check('横屏右边距等于竖屏底部 34', () => {
  assert.equal(landscape.right, 34);
  return `right=${landscape.right}`;
});
check('横屏上下对应竖屏左右，本机型为 0', () => {
  assert.deepEqual({ top: landscape.top, bottom: landscape.bottom }, { top: 0, bottom: 0 });
});
const otherWay = rotateInsets(portrait, 'landscape', { direction: 'notch-right' });
check('反方向（刘海在右）右=44、左=34', () => {
  assert.deepEqual({ left: otherWay.left, right: otherWay.right }, { left: 34, right: 44 });
});

console.log('\n== 2) 重新读取的时机：防抖窗口由转屏动画时长定出 ==');
const waitMs = rotationDebounceWaitMs({ animationMs: ROTATION_ANIMATION_MS });
console.log(`  转屏动画时长=${ROTATION_ANIMATION_MS}ms，防抖窗口=${waitMs}ms`);
check('防抖时长与动画时长一致且在参考值 300ms 的两成内', () => {
  assert.equal(waitMs, ROTATION_ANIMATION_MS);
  assert.ok(withinTolerance(waitMs, 300, 0.2));
  return `wait=${waitMs}ms（容差区间 240~360）`;
});
const stream = [
  { t: 0, insets: portrait },
  { t: 60, insets: { top: 40, bottom: 30 } },
  { t: 120, insets: { top: 30, bottom: 24 } },
  { t: 180, insets: { top: 18, bottom: 16 } },
  { t: 240, insets: { top: 6, bottom: 6 } },
  { t: 300, insets: portrait }, // 动画最后一帧：稳定值
];
const opts = { view: { width: 812, height: 375 }, device: { model: 'iPhone10,3' }, animationMs: 300 };
const replayA = replayRotation(stream, opts);
console.log(`  转屏上报 ${stream.length} 帧 -> 实际落布局 ${replayA.applications.length} 次，结算时刻=${replayA.applications[0].at}ms`);
check('动画期间的中间帧全部合并，只在 300ms 结算一次最终边距', () => {
  assert.equal(replayA.applications.length, 1);
  assert.equal(replayA.applications[0].at, 300);
  assert.deepEqual(replayA.finalMargins.margins, { top: 0, right: 34, bottom: 0, left: 44 });
  return `final left=${replayA.finalMargins.margins.left}`;
});
const shortWindow = replayRotation(stream, { ...opts, animationMs: 80 });
check('反例：窗口短于动画（80ms）会中途结算两次、漏掉/提前用中间帧', () => {
  assert.equal(shortWindow.applications.length, 2);
  assert.equal(shortWindow.applications[0].margins.margins.left, 30);
  return `应用时刻=${shortWindow.applications.map((a) => a.at).join(',')}ms`;
});

console.log('\n== 3) 异形屏判定：按设备实际形状，不按安全区是否大于零 ==');
const oldRegular = resolveMargins({ insets: {}, orientation: 'landscape', device: { screenShape: 'regular' } });
const oldWithStatusBar = classifyScreenShape({ screenShape: 'regular', model: 'OldAndroid' });
const notchDevice = classifyScreenShape({ model: 'iPhone10,3' });
console.log('  零安全区老设备形状:', oldRegular.shape, '| 最终边距:', JSON.stringify(oldRegular.margins));
console.log('  带状态栏 inset(top=20) 的老设备形状:', oldWithStatusBar,
  '| 旧判法 hasPositiveInset({top:20}) =', hasPositiveInset({ top: 20 }), '（会误判）');
console.log('  iPhone X 机型表形状:', notchDevice, '| isCutoutDevice =', isCutoutDevice({ model: 'iPhone10,3' }));
check('零安全区老设备判为 regular 且不加任何边距（期望刘海量 0，两成容差）', () => {
  assert.equal(oldRegular.shape, 'regular');
  assert.equal(oldRegular.cutout, false);
  assert.deepEqual(oldRegular.margins, { top: 0, right: 0, bottom: 0, left: 0 });
  assert.ok(withinTolerance(0, 0));
});
check('带系统栏 inset 的老设备仍按形状判 regular，避让只取实测值', () => {
  assert.equal(oldWithStatusBar, 'regular');
  const m = resolveMargins({ insets: { top: 20 }, orientation: 'portrait', device: { screenShape: 'regular' } });
  assert.equal(m.margins.top, 20); // 状态栏避让保留，不叠加刘海固定边距
});
check('刘海机型按型号识别为 notch，横屏左边距 44 在两成内', () => {
  assert.equal(notchDevice, 'notch');
  const m = resolveMargins({ insets: portrait, orientation: 'landscape', device: { model: 'iPhone10,3' } });
  assert.ok(withinTolerance(m.margins.left, 44, 0.2));
  return `left=${m.margins.left}`;
});

console.log('\n== 4) 键盘与底部安全区同时存在：取较大值 ==');
check('bottom = max(安全区 bottom 34, 键盘 300) = 300', () => {
  assert.equal(combineBottomInset(34, 300), 300);
});
check('键盘收起后回落到安全区 34；安全区更大时取安全区', () => {
  assert.equal(combineBottomInset(34, 0), 34);
  assert.equal(combineBottomInset(340, 300), 340);
});

console.log('\n== 5) 两种做法对照：可用面积与实现成本 ==');
const view = { width: 812, height: 375 };
const margins = { top: 0, right: 34, bottom: 0, left: 44 };
const decision = chooseAvoidanceStrategy({
  view,
  insets: margins,
  keyElements: ['subtitle', 'controls'],
  contentImportance: 'video',
});
for (const r of decision.ranked) {
  console.log(`  ${r.id.padEnd(14)} 可用面积=${num(r.availableArea).padStart(7)} 占比=${(r.areaRatio * 100).toFixed(1)}% 成本=${r.cost} 综合分=${r.score.toFixed(3)}`);
}
console.log('  视频场景推荐:', decision.recommended, '—', decision.reason);
check('视频 + 2 个关键元素选 key-elements', () => {
  assert.equal(decision.recommended, 'key-elements');
});
const formDecision = chooseAvoidanceStrategy({
  view, insets: margins,
  keyElements: Array.from({ length: 10 }, (_, i) => `field${i}`),
  contentImportance: 'form',
});
check('表单/10 个元素选 indent-all', () => {
  assert.equal(formDecision.recommended, 'indent-all');
});

console.log('\n== 6) 点击失效反例：切孔带由系统接管，可交互元素必须在安全区内 ==');
check('左 44px 刘海带内的点不可安全点击，x=100 可以', () => {
  assert.equal(pointInSafe({ x: 20, y: 200 }, margins, view), false);
  assert.equal(pointInSafe({ x: 100, y: 200 }, margins, view), true);
});
const subtitle = constrainRectToSafe({ x: 0, y: 340, width: 812, height: 30 }, margins, view);
check('通宽字幕被夹进安全框：x=44、宽=734，且 withinSafe 通过', () => {
  assert.deepEqual({ x: subtitle.x, width: subtitle.width }, { x: 44, width: 734 });
  assert.equal(withinSafe(subtitle, margins, view), true);
  return JSON.stringify(subtitle);
});

console.log('\n== 7) 确定性：同一次转屏重放两次，边距完全一致 ==');
const replayB = replayRotation(stream, opts);
check('两次 replayRotation 结果 deepEqual', () => {
  assert.deepEqual(replayA, replayB);
  return `final left=${replayB.finalMargins.margins.left}, applications=${replayB.applications.length}`;
});

console.log(`\n${checks - failures.length}/${checks} 项验收通过`);
if (failures.length) {
  console.error(`\n${failures.length} 项失败：`);
  for (const f of failures) console.error(`- ${f.name}: ${f.err.message}`);
  process.exitCode = 1;
} else {
  console.log('全部通过：三个量化结论（方向换算 44、时机 300ms、老设备异形判定 0 额外边距）均在两成容差内，重放确定性成立。');
}
