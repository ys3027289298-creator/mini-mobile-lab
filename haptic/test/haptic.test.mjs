
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickLevel, createThrottle, coordinate, respect, rank,
  detectCapability, detectionAccuracy,
  misTouchCost, isKeyOperation, degradationRatio,
  readHapticSwitch, powerSaverAccuracy,
  planFeedback, strategyScores, replay, withinTolerance, DEFAULT_TOLERANCE,
} from '../src/haptic.mjs';

test('点击用轻', () => {
  assert.equal(pickLevel('tap'), 'light');
});
test('错误用重', () => {
  assert.equal(pickLevel('error'), 'heavy');
});
test('未知上下文默认轻', () => {
  assert.equal(pickLevel('whatever'), 'light');
});
test('首次触发成功', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  assert.equal(th.fire('light').fired, true);
});
test('间隔内被节流', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  th.fire('light');
  t = 10;
  assert.equal(th.fire('medium').fired, false);
  assert.equal(th.flush(), 'medium');
});
test('超过间隔再触发', () => {
  let t = 0;
  const th = createThrottle({ now: () => t });
  th.fire('light');
  t = 100;
  assert.equal(th.fire('heavy').fired, true);
});
test('同时开时只留一个', () => {
  const r = coordinate(true, true);
  assert.equal(r.play, 'haptic');
  assert.equal(r.skip, 'sound');
});
test('偏好音效则跳过震动', () => {
  const r = coordinate(true, true, { prefer: 'sound' });
  assert.equal(r.play, 'sound');
});
test('只开震动', () => {
  assert.equal(coordinate(true, false).play, 'haptic');
});
test('都关则无反馈', () => {
  assert.equal(coordinate(false, false).play, null);
});
test('系统开关优先级高', () => {
  assert.equal(respect(false, true), false);
});
test('两个都开才生效', () => {
  assert.equal(respect(true, true), true);
});
test('强度可比较', () => {
  assert.ok(rank('heavy') > rank('light'));
});
test('未知强度为 0', () => {
  assert.equal(rank('x'), 0);
});

// ---- 能力探测：由能力决定实现，不看版本号 ----
test('能出波形就用波形', () => {
  assert.equal(detectCapability({ waveform: true }).impl, 'waveform');
});
test('只有固定时长就用固定时长', () => {
  assert.equal(detectCapability({ timed: true }).impl, 'timed');
});
test('只有音频通道就走音频变通', () => {
  assert.equal(detectCapability({ audio: true }).impl, 'audio');
});
test('什么都没有就不能震', () => {
  const d = detectCapability({});
  assert.equal(d.canVibrate, false);
  assert.equal(d.impl, 'none');
});
test('能力优先于版本：同一能力不同版本结果一致', () => {
  const a = detectCapability({ waveform: true, apiLevel: 21 });
  const b = detectCapability({ waveform: true, apiLevel: 34 });
  assert.equal(a.impl, b.impl);
  assert.equal(a.canVibrate, b.canVibrate);
});
test('强度步数视为支持强度', () => {
  assert.equal(detectCapability({ timed: true, intensitySteps: 5 }).hasIntensity, true);
});
test('零强度步数视为不支持', () => {
  assert.equal(detectCapability({ timed: true, intensitySteps: 0 }).hasIntensity, false);
});
test('探测判据误差不超过两成', () => {
  const cases = [
    { caps: { waveform: true }, observed: 'waveform' },
    { caps: { timed: true }, observed: 'timed' },
    { caps: { audio: true }, observed: 'audio' },
    { caps: {}, observed: 'none' },
    { caps: { waveform: true, intensity: true }, observed: 'waveform' },
  ];
  const acc = detectionAccuracy(cases);
  assert.ok(withinTolerance(1 - acc, 0), `accuracy=${acc}`);
  assert.ok(1 - acc <= DEFAULT_TOLERANCE);
});
test('探测判据有偏差时检出', () => {
  const cases = [
    { caps: { waveform: true }, observed: 'waveform' },
    { caps: { timed: true }, observed: 'waveform' },
    { caps: { audio: true }, observed: 'audio' },
  ];
  const acc = detectionAccuracy(cases);
  assert.ok(1 - acc > 0.2, `accuracy=${acc}`);
});
test('空样本返回 -1', () => {
  assert.equal(detectionAccuracy([]), -1);
});

// ---- 强度降级：不支持强度时只在关键操作震 ----
test('误触代价高的才是关键操作', () => {
  assert.equal(isKeyOperation('delete'), true);
  assert.equal(isKeyOperation('payment'), true);
  assert.equal(isKeyOperation('tap'), false);
});
test('自定义代价表', () => {
  assert.equal(isKeyOperation('export', { minCost: 3, costs: { export: 4 } }), true);
  assert.equal(misTouchCost('export', { export: 4 }), 4);
});
test('未收录操作代价为 0', () => {
  assert.equal(misTouchCost('unknown'), 0);
});
test('不支持的强度降级到关键操作', () => {
  const p = planFeedback('tap', { caps: { timed: true } });
  assert.equal(p.vibrate, false);
  assert.equal(p.reason, 'intensity_unsupported');
});
test('不支持的强度下关键操作仍然震', () => {
  const p = planFeedback('delete', { caps: { timed: true } });
  assert.equal(p.vibrate, true);
  assert.equal(p.degraded, true);
  assert.equal(p.onOff, true);
  assert.equal(p.level, null);
});
test('支持强度时普通操作也震', () => {
  const p = planFeedback('tap', { caps: { waveform: true, intensity: true }, context: 'tap' });
  assert.equal(p.vibrate, true);
  assert.equal(p.level, 'light');
  assert.equal(p.degraded, false);
});
test('能力探测无果时不震', () => {
  const p = planFeedback('delete', { caps: {} });
  assert.equal(p.vibrate, false);
  assert.equal(p.reason, 'no_capability');
});
test('降级保留比例可量化', () => {
  const events = [
    { op: 'tap' }, { op: 'tap' }, { op: 'toggle' }, { op: 'navigate' },
    { op: 'tap' }, { op: 'scroll' }, { op: 'type' }, { op: 'tap' },
    { op: 'delete' }, { op: 'payment' },
  ];
  const r = degradationRatio(events);
  assert.equal(r, 0.2);
  assert.ok(Math.abs(r - 0.2) <= DEFAULT_TOLERANCE);
});
test('降级比例误差在两成内', () => {
  const events = Array.from({ length: 100 }, (_, i) => ({ op: i < 18 ? 'delete' : 'tap' }));
  const r = degradationRatio(events);
  assert.ok(withinTolerance(r, 0.2), `ratio=${r}`);
});
test('空事件降级比例为 0', () => {
  assert.equal(degradationRatio([]), 0);
});

// ---- 省电模式：按系统开关，不按调用结果 ----
test('省电模式关震动：接口成功也算没有', () => {
  const r = readHapticSwitch({ powerSaver: true, vibrationEnabled: true }, { ok: true });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'power_saver');
  assert.equal(r.mismatch, true);
  assert.ok(r.explanation.includes('省电'));
});
test('系统震动关闭时不可震', () => {
  const r = readHapticSwitch({ vibrationEnabled: false });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'system_off');
});
test('正常状态可震', () => {
  const r = readHapticSwitch({ vibrationEnabled: true, powerSaver: false }, { ok: true });
  assert.equal(r.allowed, true);
  assert.equal(r.mismatch, false);
});
test('省电模式但该机型不限制震动仍可震', () => {
  const r = readHapticSwitch({ powerSaver: true, saverSuppressesHaptic: false });
  assert.equal(r.allowed, true);
});
test('省电读取误差不超过两成', () => {
  const cases = [
    { settings: { powerSaver: true }, observedVibrate: false },
    { settings: { vibrationEnabled: false }, observedVibrate: false },
    { settings: { powerSaver: false, vibrationEnabled: true }, observedVibrate: true },
    { settings: { powerSaver: true, saverSuppressesHaptic: false }, observedVibrate: true },
    { settings: {}, observedVibrate: true },
  ];
  const acc = powerSaverAccuracy(cases);
  assert.ok(withinTolerance(1 - acc, 0), `accuracy=${acc}`);
});
test('省电模式阻止执行计划', () => {
  const p = planFeedback('delete', { caps: { waveform: true }, settings: { powerSaver: true } });
  assert.equal(p.vibrate, false);
  assert.equal(p.reason, 'power_saver');
});
test('应用内开关关闭时不震', () => {
  const p = planFeedback('delete', { caps: { waveform: true }, settings: { vibrationEnabled: true }, appEnabled: false });
  assert.equal(p.vibrate, false);
  assert.equal(p.reason, 'app_off');
});

// ---- 两种策略：每个都震 vs 只在结果性操作震 ----
const MIXED = [
  { op: 'tap' }, { op: 'tap' }, { op: 'scroll' }, { op: 'navigate' },
  { op: 'tap' }, { op: 'toggle' }, { op: 'type' }, { op: 'tap' },
  { op: 'delete' }, { op: 'send' },
];
test('每个都震打扰更高', () => {
  const s = strategyScores(MIXED);
  assert.ok(s.every.disturbance > s.result.disturbance);
});
test('只在结果性操作震净分更高，于是被选中', () => {
  const s = strategyScores(MIXED);
  assert.equal(s.pick, 'result');
  assert.ok(s.result.net > s.every.net);
});
test('两种策略各有强度与打扰两项', () => {
  const s = strategyScores(MIXED);
  for (const k of ['every', 'result']) {
    assert.equal(typeof s[k].strength, 'number');
    assert.equal(typeof s[k].disturbance, 'number');
    assert.equal(typeof s[k].net, 'number');
  }
});
test('只在结果性操作上震的计数等于关键操作数', () => {
  const s = strategyScores(MIXED);
  assert.equal(s.result.count, 2);
  assert.equal(s.every.count, MIXED.length);
});
test('全部是关键操作时两种策略等价', () => {
  const events = [{ op: 'delete' }, { op: 'payment' }, { op: 'send' }];
  const s = strategyScores(events);
  assert.equal(s.every.strength, s.result.strength);
  assert.equal(s.every.disturbance, s.result.disturbance);
});
test('没有强度时每个都震同样退化为关键操作', () => {
  const s = strategyScores(MIXED, { intensity: false });
  assert.equal(s.every.count, s.result.count);
});
test('空事件不崩', () => {
  const s = strategyScores([]);
  assert.equal(s.pick, 'result');
  assert.equal(s.every.count, 0);
});
test('加载率高打扰多才是反例', () => {
  const taps = Array.from({ length: 50 }, () => ({ op: 'tap' }));
  const s = strategyScores(taps);
  assert.equal(s.every.net < 0, true);
  assert.equal(s.pick, 'result');
});

// ---- 重放：同一串操作两次给同样的反馈次数 ----
const OPS = [
  { op: 'tap', at: 0 }, { op: 'tap', at: 200 }, { op: 'delete', at: 400 },
  { op: 'tap', at: 410 }, { op: 'send', at: 600 }, { op: 'tap', at: 610 },
];
test('重放两次次数一致', () => {
  const ctx = { caps: { waveform: true, intensity: true }, settings: { vibrationEnabled: true } };
  const a = replay(OPS, ctx);
  const b = replay(OPS, ctx);
  assert.equal(a.count, b.count);
  assert.deepEqual(a.events, b.events);
});
test('重放结果与运行时刻无关', () => {
  const ctx = { caps: { timed: true } };
  const a = replay(OPS, ctx);
  const b = replay(OPS, ctx);
  assert.deepEqual(a.events, b.events);
});
test('无时间戳时按事件序号推进', () => {
  const ev = [{ op: 'tap' }, { op: 'tap' }, { op: 'tap' }];
  const r = replay(ev, { caps: { waveform: true, intensity: true } }, { waitMs: 0 });
  assert.equal(r.count, 3);
});
test('节流窗口内不重复震', () => {
  const ev = [{ op: 'delete', at: 0 }, { op: 'delete', at: 10 }, { op: 'delete', at: 20 }];
  const r = replay(ev, { caps: { waveform: true, intensity: true } }, { waitMs: 50 });
  assert.equal(r.count, 1);
});
test('省电模式下重放为 0', () => {
  const r = replay(OPS, { caps: { waveform: true }, settings: { powerSaver: true } });
  assert.equal(r.count, 0);
});
test('不同能力下重放次数一致', () => {
  const a = replay(OPS, { caps: { waveform: true, intensity: true } });
  const b = replay(OPS, { caps: { timed: true, intensity: true } });
  // 两个能震的探测都给出同样的调用次数，只是实现不同
  assert.equal(a.count, b.count);
});
