
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  occlusion, isCovered, scrollAmount, shouldDismiss,
  keyboardFrameFromNotification, keyboardHeight, visibleRegion,
  measureCaret, caretLine, caretScrollAmount, isCaretCovered,
  chooseStrategy, withinTolerance, reduceLayout,
} from '../src/keyboard.mjs';

test('无键盘不遮挡', () => {
  assert.equal(occlusion(800, 0).covered, false);
});
test('可见高度减去键盘', () => {
  assert.equal(occlusion(800, 300).visible, 500);
});
test('键盘比视口高时可见为 0', () => {
  assert.equal(occlusion(300, 400).visible, 0);
});
test('元素被遮住', () => {
  assert.equal(isCovered({ bottom: 600 }, { viewportHeight: 800, keyboardHeight: 300 }), true);
});
test('元素未被遮住', () => {
  assert.equal(isCovered({ bottom: 400 }, { viewportHeight: 800, keyboardHeight: 300 }), false);
});
test('偏移量参与判断', () => {
  assert.equal(isCovered({ bottom: 520 }, { viewportHeight: 800, keyboardHeight: 300, offset: 30 }), false);
});
test('不需滚动返回 0', () => {
  assert.equal(scrollAmount({ bottom: 400 }, { viewportHeight: 800, keyboardHeight: 300 }), 0);
});
test('需要滚动时滚到中部', () => {
  const a = scrollAmount({ bottom: 700 }, { viewportHeight: 800, keyboardHeight: 300 });
  assert.equal(a, 700 - 250);
});
test('聚焦时不收起', () => {
  assert.equal(shouldDismiss({ focused: true }), false);
});
test('有下一个焦点不收起', () => {
  assert.equal(shouldDismiss({ focused: false, nextFocused: true }), false);
});
test('仅滚动不收起', () => {
  assert.equal(shouldDismiss({ focused: false, scrollOnly: true }), false);
});
test('失焦且无后继才收起', () => {
  assert.equal(shouldDismiss({ focused: false }), true);
});

// ---- 键盘高度的取值方式：只认系统通知帧，不写死 ----
test('iOS 通知帧直接取真实尺寸', () => {
  const f = keyboardFrameFromNotification(
    { frame: { x: 0, y: 500, w: 375, h: 312 } },
    { screen: { w: 375, h: 812 }, platform: 'ios' },
  );
  assert.equal(keyboardHeight(f), 312);
});
test('带候选栏的帧由系统上报，不再额外加一截', () => {
  // 同一键盘：无候选栏 291，带候选栏 336，高度差异只来自通知帧
  const plain = keyboardFrameFromNotification({ frame: { x: 0, y: 521, w: 375, h: 291 } }, { screen: { w: 375, h: 812 } });
  const withBar = keyboardFrameFromNotification({ frame: { x: 0, y: 476, w: 375, h: 336 } }, { screen: { w: 375, h: 812 } });
  assert.equal(keyboardHeight(withBar) - keyboardHeight(plain), 45);
});
test('Android ime inset 四边换算成帧', () => {
  const f = keyboardFrameFromNotification(
    { ime: { left: 0, top: 1280, right: 1080, bottom: 2400 } },
    { screen: { w: 1080, h: 2400 }, platform: 'android' },
  );
  assert.deepEqual(f, { x: 0, y: 1280, w: 1080, h: 1120 });
});
test('Web visualViewport 换算键盘帧', () => {
  const f = keyboardFrameFromNotification(
    { visualViewport: { width: 390, height: 420, offsetTop: 0, offsetLeft: 0 } },
    { screen: { w: 390, h: 844 }, platform: 'web' },
  );
  assert.equal(f.h, 424);
});
test('帧超出屏幕要夹回屏幕内', () => {
  const f = keyboardFrameFromNotification(
    { frame: { x: -10, y: 500, w: 400, h: 400 } },
    { screen: { w: 375, h: 812 } },
  );
  assert.equal(f.x, 0);
  assert.equal(f.y + f.h, 812);
});
test('帧高为 0 表示已收起', () => {
  assert.equal(keyboardFrameFromNotification({ frame: { x: 0, y: 812, w: 375, h: 0 } }), null);
});
test('非法通知返回 null，高度回退为 0', () => {
  assert.equal(keyboardHeight(keyboardFrameFromNotification(null)), 0);
});

// ---- 可见区：相交求，不能用屏幕高减键盘高 ----
test('可见区为容器减去与键盘帧的相交段', () => {
  const v = visibleRegion(
    { x: 0, y: 500, w: 375, h: 312 },
    { x: 0, y: 0, w: 375, h: 812 },
  );
  assert.deepEqual(v, { x: 0, y: 0, w: 375, h: 500 });
});
test('反例：容器带顶部偏移且底部留安全区时，减法算错，相交法正确', () => {
  // 容器从 y=120 开始（顶栏），底 778（留 34 安全区）；键盘帧 y=500、高 312 贴屏底
  const frame = { x: 0, y: 500, w: 375, h: 312 };
  const container = { x: 0, y: 120, w: 375, h: 658 };
  const naive = container.h - frame.h; // 346：两个高度不在同一坐标系，硬减
  const v = visibleRegion(frame, container);
  assert.equal(naive, 346);
  assert.equal(v.h, 380);               // 500 − 120，只减掉真实相交段
  assert.notEqual(naive, v.h);
});
test('横屏反例：转屏后容器不再占满整屏，减法算错而相交法成立', () => {
  // 横屏：屏幕 812x375。容器在安全区内，y=32、高 311（底 343）；
  // 键盘帧仍是系统上报的真实矩形，y=275、高 100，与容器只重叠 68
  const frame = { x: 0, y: 275, w: 812, h: 100 };
  const container = { x: 0, y: 32, w: 812, h: 311 };
  const naive = container.h - frame.h;   // 211：拿容器高直接减帧高，坐标系混了
  const v = visibleRegion(frame, container);
  assert.equal(naive, 211);
  assert.equal(v.h, 275 - 32);           // 243：只减掉真实相交的那段
  assert.notEqual(v.h, naive);
});
test('键盘与容器不相交时可见区等于整个容器', () => {
  const v = visibleRegion(
    { x: 0, y: 900, w: 375, h: 100 },
    { x: 0, y: 0, w: 375, h: 500 },
  );
  assert.deepEqual(v, { x: 0, y: 0, w: 375, h: 500 });
});
test('无键盘帧时可见区就是容器', () => {
  assert.deepEqual(
    visibleRegion(null, { x: 0, y: 0, w: 375, h: 812 }),
    { x: 0, y: 0, w: 375, h: 812 },
  );
});

// ---- 光标的判定：按光标不按输入框 ----
test('有直接接口时用接口返回的光标矩形', () => {
  const c = measureCaret({ directRect: { top: 640, bottom: 664 } });
  assert.deepEqual(c, { top: 640, bottom: 664, source: 'direct' });
});
test('没有直接接口时按行测量', () => {
  // 输入框顶 480、行高 24，光标在第三行（行号 2）
  const c = measureCaret({ inputTop: 480, lineIndex: 2, lineHeight: 24 });
  assert.deepEqual(c, { top: 528, bottom: 552, source: 'measured' });
});
test('多行框整体可见但第三行仍在键盘下：按框判断会漏', () => {
  const visible = { x: 0, y: 0, w: 375, h: 500 };
  // 框底 540 被挡，但第一行 480 已可见——按框只知道「要滚」，按光标才知道滚多少
  const caret = measureCaret({ inputTop: 480, lineIndex: 2, lineHeight: 24 });
  assert.equal(isCaretCovered(caret, visible), true);
  const delta = caretScrollAmount(caret, visible);
  // 式子：光标底边 − 可见区一半 = 552 − 250
  assert.equal(delta, 552 - 250);
});
test('光标行号：换行符计数', () => {
  assert.equal(caretLine('a\nb\nc', 5), 2);
});
test('自动换行按每行容量折行', () => {
  // 第三行内的第 13 个字符：换行行 2 + 折行行 1 = 3
  assert.equal(caretLine('aaaaaaaaaaaaa', 13, { charsPerLine: 6 }), 2);
});
test('光标已在可见区中部以上时不产生滚动', () => {
  const visible = { x: 0, y: 0, w: 375, h: 500 };
  const caret = measureCaret({ directRect: { top: 200, bottom: 224 } });
  assert.equal(caretScrollAmount(caret, visible), 0);
});
test('已有滚动位置参与计算，滚动量不会重复叠加', () => {
  const visible = { x: 0, y: 0, w: 375, h: 500 };
  const caret = { top: 640, bottom: 664, source: 'direct' };
  assert.equal(caretScrollAmount(caret, visible, { scrollTop: 300 }), 664 - 250 - 300);
});

// ---- 取舍：滚到中部，露得多与上下文被推走的折中 ----
test('中部目标而非可见区上沿', () => {
  const visible = { h: 500 };
  const caret = { top: 700, bottom: 724 };
  const delta = caretScrollAmount(caret, visible);
  assert.equal(delta, 724 - 250);
  assert.ok(delta < 724); // 比贴边滚少推走上下文
});

// ---- 两种做法对照，按成本与连贯性排序 ----
test('默认排序选滚整页：连贯性胜出', () => {
  const { pick, ranked } = chooseStrategy();
  assert.equal(pick, 'scroll-page');
  assert.equal(ranked[0].total, 3 * 0.5 + 5 * 0.5);
  assert.equal(ranked.length, 2);
});
test('只看实现成本时选输入框上移', () => {
  const { pick } = chooseStrategy(undefined, { weights: { cost: 1, coherence: 0 } });
  assert.equal(pick, 'lift-input');
});
test('同分时按字典序，结果稳定', () => {
  const scores = {
    'scroll-page': { cost: 4, coherence: 4 },
    'lift-input': { cost: 4, coherence: 4 },
  };
  assert.equal(chooseStrategy(scores).pick, 'lift-input');
});

// ---- 三个结论误差不超过两成 ----
test('键盘高度与系统实测误差两成内', () => {
  // 实测 312，估算 340，偏差 9%
  assert.equal(withinTolerance(340, 312), true);
  assert.equal(withinTolerance(400, 312), false);
});
test('滚动目标位置两成内', () => {
  const expected = 302;
  assert.equal(withinTolerance(330, expected), true);
  assert.equal(withinTolerance(400, expected), false);
});
test('光标位置两成内；期望值为 0 时要求精确为 0', () => {
  assert.equal(withinTolerance(20, 24), true);
  assert.equal(withinTolerance(20, 0), false);
  assert.equal(withinTolerance(0, 0), true);
});

// ---- 同一串输入重放两次给同样的位置 ----
test('事件序列重放结果完全一致', () => {
  const events = [
    { type: 'keyboard', platform: 'ios', frame: { x: 0, y: 500, w: 375, h: 312 } },
    { type: 'selection', measurement: { inputTop: 480, lineIndex: 2, lineHeight: 24 } },
  ];
  const initial = { screen: { w: 375, h: 812 }, container: { x: 0, y: 0, w: 375, h: 812 } };
  const a = reduceLayout(events, initial);
  const b = reduceLayout(events, initial);
  assert.deepEqual(a, b);
  // 可见区 500，光标底边 552，目标中部 250 → 滚动量 302
  assert.equal(a.steps[1].delta, 552 - 250);
  assert.equal(a.steps[1].visible.h, 500);
});
test('收起键盘后可见区恢复、滚动量归零', () => {
  const events = [
    { type: 'keyboard', frame: { x: 0, y: 500, w: 375, h: 312 } },
    { type: 'keyboard', frame: { x: 0, y: 812, w: 375, h: 0 } },
  ];
  const initial = { screen: { w: 375, h: 812 }, container: { x: 0, y: 0, w: 375, h: 812 } };
  const { steps } = reduceLayout(events, initial);
  assert.equal(steps[0].visible.h, 500);
  assert.equal(steps[1].visible.h, 812);
});
test('滚动事件先改变基线，后续滚动量据此计算', () => {
  const events = [
    { type: 'keyboard', frame: { x: 0, y: 500, w: 375, h: 312 } },
    { type: 'selection', measurement: { directRect: { top: 640, bottom: 664 } } },
    { type: 'scroll', delta: 300 },
  ];
  const initial = { screen: { w: 375, h: 812 }, container: { x: 0, y: 0, w: 375, h: 812 } };
  const { state, steps } = reduceLayout(events, initial);
  assert.equal(state.scrollTop, 300);
  // 基线已抬到 300：664 − 250 − 300 = 114
  assert.equal(steps[2].delta, 114);
  assert.equal(steps[2].targetScrollTop, 414);
});
