
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  THRESHOLDS, MUTEX_TABLE,
  canTurnOn, autoOff, thermalAction, brightness, reconcile,
  conflictsWith, requestUse, initialState, applyCommand, backgroundCheck, createTorch,
} from '../src/torch.mjs';

// ---- 开灯前检查 ----

test('正常可开', () => {
  assert.equal(canTurnOn({ battery: 0.8, temperature: 30 }).ok, true);
});
test('过热不可开', () => {
  assert.equal(canTurnOn({ temperature: 50, battery: 0.8 }).reason, 'too_hot');
});
test('电量低不可开', () => {
  assert.equal(canTurnOn({ battery: 0.1, temperature: 30 }).reason, 'low_battery');
});
test('相机占用不可开', () => {
  assert.equal(canTurnOn({ cameraInUse: true, battery: 0.8, temperature: 30 }).reason, 'camera_busy');
});
test('已过热标记不可开', () => {
  assert.equal(canTurnOn({ overheated: true, battery: 0.8, temperature: 30 }).reason, 'overheated');
});
test('冷却期内不可开', () => {
  const r = canTurnOn({ battery: 0.8, temperature: 30, cooledUntil: 5000, now: 1000 });
  assert.equal(r.reason, 'cooling');
});
test('冷却期过可再开', () => {
  assert.equal(canTurnOn({ battery: 0.8, temperature: 30, cooledUntil: 5000, now: 6000 }).ok, true);
});
test('闪光灯占用时不可开', () => {
  const r = canTurnOn({ battery: 0.8, temperature: 30, activeLed: ['flash'] });
  assert.equal(r.reason, 'led_busy');
  assert.deepEqual(r.conflicts, ['flash']);
});

// ---- 超时自动关 ----

test('未超时长不关', () => {
  assert.equal(autoOff(0, 1000).off, false);
});
test('超时长要关', () => {
  assert.equal(autoOff(0, 700000).off, true);
});
test('没开过不关', () => {
  assert.equal(autoOff(null, 1000).off, false);
});
test('到上限前给提醒', () => {
  const r = autoOff(0, 9 * 60000);
  assert.equal(r.off, false);
  assert.equal(r.warn, true);
});
test('上限可配置', () => {
  assert.equal(autoOff(0, 5000, { maxOnMs: 3000 }).off, true);
});
test('时钟回拨不产生负时长', () => {
  assert.equal(autoOff(100, 0).onMs, 0);
});

// ---- 温度分档 ----

test('常温全功率', () => {
  assert.equal(thermalAction(30).action, 'normal');
});
test('到热阈值先降档', () => {
  const r = thermalAction(THRESHOLDS.hotTemp);
  assert.equal(r.action, 'step_down');
  assert.equal(r.level, 1);
});
test('到关断阈值直接断开', () => {
  const r = thermalAction(THRESHOLDS.cutoffTemp);
  assert.equal(r.action, 'cutoff');
  assert.equal(r.level, 0);
});
test('温度非法只标记', () => {
  assert.equal(thermalAction(NaN).action, 'unknown');
});

// ---- 亮度与同步 ----

test('零亮度关灯', () => {
  assert.equal(brightness(0).torch, false);
});
test('非零只能开', () => {
  assert.equal(brightness(5).torch, true);
});
test('状态一致不变', () => {
  assert.equal(reconcile(true, true).changed, false);
});
test('状态不一致以系统为准', () => {
  const r = reconcile(true, false);
  assert.equal(r.state, false);
  assert.equal(r.changed, true);
});

// ---- 互斥表 ----

test('表是对称的', () => {
  for (const [a, list] of Object.entries(MUTEX_TABLE)) {
    for (const b of list) assert.ok(MUTEX_TABLE[b]?.includes(a), `${a}<->${b}`);
  }
});
test('手电筒与闪光灯互斥', () => {
  assert.equal(conflictsWith('torch', 'flash'), true);
});
test('互斥双向都成立', () => {
  assert.equal(conflictsWith('flash', 'torch'), true);
});
test('同项不冲突', () => {
  assert.equal(conflictsWith('torch', 'torch'), false);
});
test('拍照只和手电筒冲突', () => {
  assert.equal(conflictsWith('camera', 'flash'), false);
});
test('申请闪光灯时手电筒让位', () => {
  const r = requestUse('flash', ['torch']);
  assert.deepEqual(r.conflicts, ['torch']);
  assert.deepEqual(r.nextHeld, ['flash']);
});
test('无关资源一起占用', () => {
  const r = requestUse('camera', ['fill_light']);
  assert.equal(r.ok, true);
});

// ---- 状态机：按钮、后台、系统 ----

test('按钮只改状态，由 store 记录', () => {
  const t = createTorch({ now: () => 100 });
  const r = t.command('on', { battery: 0.8, temperature: 30 });
  assert.equal(r.blocked, null);
  assert.equal(t.getState().on, true);
  assert.equal(t.getState().since, 100);
});
test('误触开灯后屏幕熄灭也能靠后台关掉', () => {
  const t = createTorch({ now: () => 100 });
  t.command('on', { battery: 0.8, temperature: 30 });
  // 期间不再按屏幕，只靠周期任务
  const r = t.tick({ now: 100 + THRESHOLDS.maxOnMs, temperature: 30 });
  assert.equal(t.getState().on, false);
  assert.equal(t.getState().reason, 'timeout');
  assert.ok(r.actions.includes('timeout_off'));
});
test('后台到点通知系统关灯', () => {
  const calls = [];
  const t = createTorch({ now: () => 0, system: { setTorch: (on, s) => calls.push([on, s.reason]) } });
  t.command('on', { battery: 0.8, temperature: 30 });
  t.tick({ now: THRESHOLDS.maxOnMs, temperature: 30 });
  assert.deepEqual(calls.at(-1), [false, 'timeout']);
});
test('拍照占用后台自动关手电', () => {
  const t = createTorch({ now: () => 0 });
  t.command('on', { battery: 0.8, temperature: 30 });
  const r = t.tick({ now: 1000, temperature: 30, activeLed: ['camera'] });
  assert.equal(t.getState().on, false);
  assert.equal(t.getState().reason, 'led_conflict');
  assert.ok(r.actions.includes('led_release'));
});
test('过热先降档不关灯', () => {
  const t = createTorch({ now: () => 0 });
  t.command('on', { battery: 0.8, temperature: 30 });
  const r = t.tick({ now: 1000, temperature: THRESHOLDS.hotTemp });
  assert.equal(t.getState().on, true);
  assert.equal(t.getState().level, 1);
  assert.ok(r.actions.includes('step_down'));
});
test('温度回落恢复全功率', () => {
  const t = createTorch({ now: () => 0 });
  t.command('on', { battery: 0.8, temperature: 30 });
  t.tick({ now: 1000, temperature: THRESHOLDS.hotTemp });
  const r = t.tick({ now: 2000, temperature: 30 });
  assert.equal(t.getState().level, 2);
  assert.ok(r.actions.includes('step_up'));
});
test('过热到关断阈值强制熄灭并冷却', () => {
  const t = createTorch({ now: () => 0 });
  t.command('on', { battery: 0.8, temperature: 30 });
  t.tick({ now: 1000, temperature: THRESHOLDS.cutoffTemp });
  assert.equal(t.getState().on, false);
  assert.equal(t.getState().reason, 'overheat');
  assert.equal(t.getState().cooledUntil, 1000 + THRESHOLDS.cooldownMs);
  const blocked = t.command('on', { battery: 0.8, temperature: 30 });
  assert.equal(blocked.blocked, 'cooling');
});
test('系统已关时跟随系统', () => {
  const t = createTorch({ now: () => 0 });
  t.command('on', { battery: 0.8, temperature: 30 });
  t.tick({ now: 1000, systemOn: false });
  assert.equal(t.getState().on, false);
  assert.equal(t.getState().reason, 'system');
});
test('系统在后台打开时客户端同步', () => {
  const t = createTorch({ now: () => 0 });
  const r = t.sync(true, { now: 500 });
  assert.equal(r.changed, true);
  assert.equal(t.getState().on, true);
  assert.equal(t.getState().since, 500);
});
test('按钮再次按下即关灯', () => {
  const t = createTorch({ now: () => 0 });
  t.command('on', { battery: 0.8, temperature: 30 });
  t.command('toggle', { now: 10 });
  assert.equal(t.getState().on, false);
  assert.equal(t.getState().reason, 'user');
});
test('未知命令不改状态', () => {
  const t = createTorch({ now: () => 0 });
  const r = t.command('wat');
  assert.equal(r.blocked, 'unknown_command');
  assert.equal(t.getState().on, false);
});
