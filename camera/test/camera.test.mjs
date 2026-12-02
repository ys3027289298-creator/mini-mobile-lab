
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextFocus,
  replayFocus,
  minDecodePixels,
  pickResolution,
  scanWindow,
  exposureBias,
  mapOrientation,
  degrade,
} from '../src/camera.mjs';

const res = [{ w: 640, h: 480 }, { w: 1280, h: 720 }, { w: 1920, h: 1080 }];
const within20 = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) <= expected * 0.2, `${actual} 与 ${expected} 偏差超过两成`);

// --- 对焦策略：进页锁一次，点屏重对焦，不连续自动 ---
test('进入扫码页对焦一次并锁定', () => {
  assert.deepEqual(nextFocus('idle', 'enter'), { state: 'locked', action: 'focus_once' });
});
test('点屏重新对焦一次再锁定', () => {
  assert.deepEqual(nextFocus('locked', 'tap'), { state: 'locked', action: 'refocus_once' });
});
test('帧到达不触发自动对焦（避免低光拉风箱）', () => {
  assert.deepEqual(nextFocus('locked', 'frame'), { state: 'locked', action: 'none' });
});
test('同一段取景事件重放两次结果一致', () => {
  const events = ['enter', 'frame', 'frame', 'tap', 'frame'];
  assert.deepEqual(replayFocus(events), replayFocus(events));
  assert.equal(replayFocus(events).state, 'locked');
});

// --- 分辨率档位：由解码所需最小像素数定出 ---
test('最小像素数由模块数和每模块像素推出', () => {
  // 57×5=285px 码宽，占 25% 面积 → 325800 左右
  within20(minDecodePixels(), 325800);
});
test('默认需求落在 720p 档（30fps 跟手）', () => {
  assert.deepEqual(pickResolution(minDecodePixels(), res), { w: 1280, h: 720 });
});
test('需求很小取最小档', () => {
  assert.deepEqual(pickResolution(100, res), { w: 640, h: 480 });
});
test('需求超最大取最大', () => {
  assert.deepEqual(pickResolution(99999999, res), { w: 1920, h: 1080 });
});
test('超过需求就是浪费：不选比所需更大的档', () => {
  const need = minDecodePixels();
  const picked = pickResolution(need, res);
  const smaller = res.filter((r) => r.w * r.h < picked.w * picked.h);
  assert.ok(smaller.every((r) => r.w * r.h < need));
});
test('空列表返回 null', () => {
  assert.equal(pickResolution(1, []), null);
});

// --- 取景框边长：由最小可识别码的像素宽度反推 ---
test('边长 ≈ 最小码像素宽 × 余量，误差两成内', () => {
  const w = scanWindow({ viewW: 1280, viewH: 720, minCodePx: 285, margin: 1.5 });
  within20(w.w, 285 * 1.5);
});
test('取景框居中', () => {
  const w = scanWindow({ viewW: 400, viewH: 400, minCodePx: 100 });
  assert.equal(w.x, 200 - w.w / 2);
});
test('框不越界：码比屏大时裁到屏宽', () => {
  const w = scanWindow({ viewW: 100, viewH: 800, minCodePx: 500 });
  assert.ok(w.w <= 100 && w.h <= 800);
});
test('同一参数重放两次给同样的框', () => {
  const args = { viewW: 1280, viewH: 720, minCodePx: 285 };
  assert.deepEqual(scanWindow(args), scanWindow(args));
});

// --- 曝光反例：屏幕反光要负补偿压暗 ---
test('屏幕反光场景给负曝光补偿', () => {
  assert.ok(exposureBias('screen_glare') < 0);
});
test('普通场景不动曝光', () => {
  assert.equal(exposureBias('normal'), 0);
});

// --- 方向与权限（原有行为不变） ---
test('方向换算', () => {
  assert.equal(mapOrientation(90, 0), 90);
});
test('负角度归正', () => {
  assert.equal(mapOrientation(0, 90), 270);
});
test('拒绝给出去设置', () => {
  assert.equal(degrade('denied').action, 'open_settings');
});
test('永久拒绝提示', () => {
  assert.ok(degrade('blocked').message.includes('永久'));
});
test('占用让等待', () => {
  assert.equal(degrade('busy').action, 'wait');
});
test('未知原因给通用提示', () => {
  assert.equal(degrade('x').action, 'none');
});
