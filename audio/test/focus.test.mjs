
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  requestFocus,
  resume,
  onInterrupt,
  effective,
  FOCUS_KIND,
  DEVICE_KIND,
  incumbentReaction,
  remainingHoldMs,
  RELEASE_MARGIN_MS,
  AUDIBLE_TIMING_TOLERANCE_MS,
  DEFAULT_DUCK_LEVEL,
  classifyDevice,
  isPrivateDevice,
  decideRouteLoss,
  compareFocusStrategies,
  createAudioFocusManager,
} from '../src/audio.mjs';

// 手动虚拟时钟：测试里改 t，管理器通过注入的 now() 读时间。
function createClock(start = 0) {
  let t = start;
  return {
    get t() { return t; },
    now: () => t,
    set(v) { t = v; return t; },
    advance(ms) { t += ms; return t; },
  };
}

function fakePlayerWithEnd() {
  return { onEnded(cb) { this._ended = cb; }, end() { this._ended?.(); } };
}

// ---------------------------------------------------------------------------
// 既有原语的关键契约（与 audio.test.mjs 互为备份）
// ---------------------------------------------------------------------------

test('既有焦点原语：transient 压低、长音 busy、音量相乘', () => {
  assert.equal(requestFocus('music', 'transient').duck, 'music');
  assert.equal(requestFocus('music', 'call').reason, 'busy');
  assert.equal(effective(0.5, 0.5), 0.25);
  assert.equal(resume({ wasPlaying: true, position: 42 }).position, 42);
  assert.equal(onInterrupt('pause').action, 'pause');
});

// ---------------------------------------------------------------------------
// 释放计时公式：剩余占用 = 提示时长 + 余量 - 已播放进度
// ---------------------------------------------------------------------------

test('剩余占用公式按式子计算', () => {
  assert.equal(remainingHoldMs({ durationMs: 5000, marginMs: 200, playedMs: 1200 }), 4000);
});

test('公式默认余量就是 200ms 调度余量', () => {
  assert.equal(RELEASE_MARGIN_MS, 200);
  assert.equal(AUDIBLE_TIMING_TOLERANCE_MS, 200);
  assert.equal(remainingHoldMs({ durationMs: 1000 }), 1200);
  assert.equal(remainingHoldMs({ durationMs: 1000, playedMs: 0 }), 1200);
});

test('已播放超过总时长时剩余占用夹到 0，不为负', () => {
  assert.equal(remainingHoldMs({ durationMs: 100, marginMs: 200, playedMs: 500 }), 0);
  assert.equal(remainingHoldMs({ durationMs: -5, marginMs: -1, playedMs: 9 }), 0);
});

test('公式对非数字输入安全', () => {
  assert.equal(remainingHoldMs({ durationMs: 'abc', marginMs: null, playedMs: undefined }), RELEASE_MARGIN_MS);
});

// ---------------------------------------------------------------------------
// 焦点类型 -> 对方反应
// ---------------------------------------------------------------------------

test('独占让对方停止，短暂独占让对方压低，混音并行', () => {
  assert.equal(incumbentReaction(FOCUS_KIND.GAIN), 'stop');
  assert.equal(incumbentReaction(FOCUS_KIND.TRANSIENT), 'duck');
  assert.equal(incumbentReaction(FOCUS_KIND.TRANSIENT_EXCLUSIVE), 'stop');
  assert.equal(incumbentReaction(FOCUS_KIND.MIX), 'mix');
  assert.equal(incumbentReaction('whatever'), 'none');
});

// ---------------------------------------------------------------------------
// 设备隐私判定与拔出处置
// ---------------------------------------------------------------------------

test('耳机类设备判定为私密', () => {
  for (const d of ['wired_headphone', DEVICE_KIND.WIRED_EARPHONE, 'bluetooth_headset', 'bluetooth_earbuds', 'headphones', 'earbuds', '蓝牙耳机', '有线耳机']) {
    assert.equal(isPrivateDevice(d), true, `应判为私密: ${d}`);
    assert.equal(decideRouteLoss(d).action, 'pause', `应暂停: ${d}`);
  }
});

test('蓝牙音箱等共享设备断开可以继续', () => {
  for (const d of ['bluetooth_speaker', 'bt_speaker', 'speaker', 'builtin_speaker', 'car_audio', '蓝牙音箱', '车载蓝牙']) {
    assert.equal(isPrivateDevice(d), false, `应判为共享: ${d}`);
    assert.equal(decideRouteLoss(d).action, 'continue', `应继续: ${d}`);
  }
});

test('显式 private 标志优先于类型推断', () => {
  assert.equal(classifyDevice({ kind: 'bluetooth_speaker', private: true }).private, true);
  assert.equal(decideRouteLoss({ kind: 'unknown', private: true }).action, 'pause');
  assert.equal(decideRouteLoss({ kind: 'unknown', private: false }).action, 'continue');
});

test('未知设备归一化为 unknown 且不私密', () => {
  const info = classifyDevice('future-device-x');
  assert.equal(info.kind, DEVICE_KIND.UNKNOWN);
  assert.equal(info.private, false);
  assert.equal(classifyDevice(null).known, false);
});

// ---------------------------------------------------------------------------
// 三种做法对照：独占反例 vs 短暂压低恢复 vs 直接混音
// ---------------------------------------------------------------------------

test('同一串提示全用独占：音乐每次都被停掉', () => {
  const r = compareFocusStrategies(['nav-1', 'nav-2', 'nav-3']);
  assert.equal(r.exclusive.stops, 3);
  assert.equal(r.exclusive.recovered, 0);
  assert.equal(r.exclusive.musicStoppedRepeatedly, true);
  assert.ok(r.exclusive.rounds.every((x) => x.musicAfterRequest === 'stopped'));
});

test('同一串提示用短暂压低：每次压低后都恢复', () => {
  const r = compareFocusStrategies([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.equal(r.transientDuck.ducks, 3);
  assert.equal(r.transientDuck.recovered, 3);
  assert.equal(r.transientDuck.stops, 0);
  assert.ok(r.transientDuck.rounds.every((x) => x.musicAfterRequest === 'ducked' && x.musicRestored === true));
});

test('直接混音：音乐全程不停，但提示有被掩盖风险', () => {
  const r = compareFocusStrategies(['x', 'y']);
  assert.equal(r.mix.stops, 0);
  assert.equal(r.mix.prompts, 2);
  assert.ok(r.mix.rounds.every((x) => x.musicAfterRequest === 'playing' && x.maskingRisk === true));
});

test('空提示串三种策略都安全', () => {
  const r = compareFocusStrategies([]);
  assert.equal(r.prompts, 0);
  assert.equal(r.exclusive.stops, 0);
  assert.equal(r.transientDuck.recovered, 0);
});

// ---------------------------------------------------------------------------
// 管理器：导航提示 -> 短暂压低 -> 播完释放 -> 恢复
// ---------------------------------------------------------------------------

test('导航提示申请 transient：音乐被压低但仍在播放', () => {
  const clock = createClock(0);
  const m = createAudioFocusManager({ now: clock.now });
  m.musicStart({ positionMs: 1000 });

  const r = m.playNavPrompt({ id: 'nav-1', durationMs: 3000 });
  assert.equal(r.completion, 'timer'); // 没给播放器回调
  assert.equal(r.releaseAt, 3200); // 1000? 起点 t=0 -> 3000+200
  const s = m.state;
  assert.equal(s.music.playing, true);
  assert.equal(s.music.ducked, true);
  assert.equal(s.music.volume, DEFAULT_DUCK_LEVEL);
  assert.equal(s.holder, 'prompt');

  const req = m.events.find((e) => e.type === 'focus-request');
  assert.equal(req.kind, FOCUS_KIND.TRANSIENT);
  assert.equal(req.duck, 'music');
  const duck = m.events.find((e) => e.type === 'duck');
  assert.equal(duck.from, 1);
  assert.equal(duck.to, DEFAULT_DUCK_LEVEL);
});

test('释放时机在播放完毕：刚开始时不会恢复，到点 tick 才恢复', () => {
  const clock = createClock(0);
  const m = createAudioFocusManager({ now: clock.now });
  m.musicStart();
  m.playNavPrompt({ id: 'nav', durationMs: 1000 });

  // 刚开播（t=0）：仍压低
  assert.equal(m.state.music.ducked, true);

  clock.set(1199);
  const before = m.tick();
  assert.equal(before.fired.length, 0);
  assert.equal(m.state.music.ducked, true); // 余量未到，不能提前弹回

  clock.set(1200);
  const after = m.tick();
  assert.equal(after.fired.length, 1);
  assert.equal(after.fired[0].source, 'timer');
  assert.equal(m.state.music.ducked, false);
  assert.equal(m.state.music.volume, 1);
  assert.equal(m.state.holder, 'music');

  const end = m.events.find((e) => e.type === 'prompt-end');
  assert.equal(end.source, 'timer');
  assert.equal(end.t, 1200);
  assert.ok(m.events.some((e) => e.type === 'focus-release'));
  assert.ok(m.events.some((e) => e.type === 'unduck' && e.to === 1));
});

test('有播完回调时以回调为准，在播完瞬间精确释放', () => {
  const clock = createClock(0);
  const m = createAudioFocusManager({ now: clock.now });
  m.musicStart();
  const player = fakePlayerWithEnd();

  const r = m.playNavPrompt({ id: 'nav-cb', durationMs: 9999, player });
  assert.equal(r.completion, 'callback');
  assert.equal(r.releaseAt, null); // 回调路径不设定时释放点

  clock.set(2600); // 实际播完时刻（与预估时长无关）
  player.end();

  assert.equal(m.state.music.ducked, false);
  const end = m.events.find((e) => e.type === 'prompt-end');
  assert.equal(end.source, 'callback');
  assert.equal(end.t, 2600);
  // 回调后再 tick 也不会重复释放
  assert.equal(m.tick().fired.length, 0);
});

test('播放器用 addEventListener("ended") 形态也能识别回调', () => {
  const clock = createClock(0);
  const m = createAudioFocusManager({ now: clock.now });
  m.musicStart();
  const listeners = {};
  const player = { addEventListener(type, cb) { listeners[type] = cb; } };
  m.playNavPrompt({ id: 'nav-ael', player });
  assert.equal(m.state.music.ducked, true);
  listeners.ended();
  assert.equal(m.state.music.ducked, false);
  assert.equal(m.events.find((e) => e.type === 'prompt-end').source, 'callback');
});

test('回调重复到达不会破坏状态，恢复事件只发一次', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart();
  const player = fakePlayerWithEnd();
  m.playNavPrompt({ id: 'nav-double', player });
  player.end();
  player.end(); // 重复回调
  assert.equal(m.events.filter((e) => e.type === 'unduck').length, 1);
  assert.equal(m.state.music.ducked, false);
});

test('progress 同步用公式重算释放点：duration+margin-played', () => {
  const clock = createClock(0);
  const m = createAudioFocusManager({ now: clock.now });
  m.musicStart();
  m.playNavPrompt({ id: 'nav-p', durationMs: 1000, marginMs: 200 });
  // t=100 时已播放 400ms -> 剩余 = 1000+200-400 = 800 -> 释放点 900
  clock.set(100);
  const r = m.reportPromptProgress(400);
  assert.equal(r.releaseAt, 900);
  clock.set(899);
  assert.equal(m.tick().fired.length, 0);
  clock.set(900);
  assert.equal(m.tick().fired.length, 1);
  assert.equal(m.state.music.ducked, false);
});

test('没有活动提示时完成/进度/tick 都是安全的空操作', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  assert.equal(m.completePrompt('x').reason, 'no_active_prompt');
  assert.equal(m.reportPromptProgress(10).reason, 'no_active_prompt');
  assert.equal(m.tick().fired.length, 0);
});

test('releaseFocus 是显式释放入口：调用后压低恢复、焦点释放', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart();
  m.playNavPrompt({ id: 'nav-release', durationMs: 9999 }); // 无回调 -> 长计时，不会自动到期
  assert.equal(m.state.music.ducked, true);
  const r = m.releaseFocus('nav-release');
  assert.equal(r.released, true);
  assert.equal(r.source, 'manual');
  assert.equal(m.state.music.ducked, false);
  assert.ok(m.events.some((e) => e.type === 'focus-release' && e.id === 'nav-release'));
});

test('事件轨迹是纯数据拷贝，外部修改不影响管理器内部', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart();
  m.playNavPrompt({ id: 'nav', durationMs: 100 });
  const events = m.events;
  events[0].type = 'HACKED';
  events.push({ fake: true });
  assert.notEqual(m.events[0].type, 'HACKED');
  assert.equal(m.events.length, events.length - 1);
});

// ---------------------------------------------------------------------------
// 来电：系统级中断 -> 暂停 + 应用内位置记忆 -> 挂断从原位置继续
// ---------------------------------------------------------------------------

test('来电暂停音乐并记住位置，结束后从该位置继续而非从头', () => {
  const clock = createClock(0);
  const m = createAudioFocusManager({ now: clock.now });
  m.musicStart({ positionMs: 0 });
  m.reportPosition(12000); // 宿主同步真实进度

  const incoming = m.callIncoming();
  assert.equal(incoming.action, 'pause');
  assert.equal(incoming.resume, true);
  assert.equal(incoming.savedPositionMs, 12000);
  assert.equal(m.state.music.playing, false);
  assert.equal(m.state.callSession.savedPositionMs, 12000);

  clock.set(9000);
  const ended = m.callEnded();
  assert.equal(ended.action, 'play');
  assert.equal(ended.position, 12000);
  assert.equal(m.state.music.playing, true);
  assert.equal(m.state.music.positionMs, 12000);
  const resumeEvt = m.events.filter((e) => e.type === 'music-resume').at(-1);
  assert.equal(resumeEvt.positionMs, 12000);
});

test('来电时传入位置优先于管理器缓存（系统回调不带位置，应用用自己的）', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart({ positionMs: 100 });
  const r = m.callIncoming({ positionMs: 7777 });
  assert.equal(r.savedPositionMs, 7777);
  assert.equal(m.callEnded().position, 7777);
});

test('本来没在播放时来电结束不制造播放', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  const inr = m.callIncoming();
  assert.equal(inr.wasPlaying, false);
  const out = m.callEnded();
  assert.equal(out.action, 'none');
  assert.equal(out.reason, 'was_not_playing');
  assert.equal(m.state.music.playing, false);
});

test('来电打断正在播报的提示：提示先释放，音乐按来电暂停', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart();
  m.playNavPrompt({ id: 'nav-loud', durationMs: 5000 });
  assert.equal(m.state.activePrompt.id, 'nav-loud');

  m.callIncoming();
  assert.equal(m.state.activePrompt, null);
  const endEvt = m.events.find((e) => e.type === 'prompt-end');
  assert.equal(endEvt.source, 'call-interrupt');
  assert.equal(m.state.music.playing, false);
  assert.ok(m.events.some((e) => e.type === 'focus-release'));

  const out = m.callEnded();
  assert.equal(out.position, 0); // musicStart 位置为 0
  assert.equal(m.state.music.playing, true);
});

test('没有来电时调用 callEnded 返回 no_active_call', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  assert.equal(m.callEnded().reason, 'no_active_call');
});

// ---------------------------------------------------------------------------
// 蓝牙设备拔出：按私密性决定暂停或继续，暂停同样记住位置
// ---------------------------------------------------------------------------

test('私密耳机拔出：暂停在当前位置，恢复时回到该位置', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart({ positionMs: 0 });
  m.reportPosition(15000);

  const r = m.deviceDisconnected('bluetooth_headset');
  assert.equal(r.action, 'pause');
  assert.equal(r.private, true);
  assert.equal(r.savedPositionMs, 15000);
  assert.equal(m.state.music.playing, false);
  assert.equal(m.state.routePause.positionMs, 15000);

  const resumed = m.resumeAfterRoute();
  assert.equal(resumed.action, 'play');
  assert.equal(resumed.positionMs, 15000);
  assert.equal(m.state.music.positionMs, 15000);
});

test('蓝牙音箱断开：不暂停，音乐继续', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart({ positionMs: 9000 });
  const r = m.deviceDisconnected('bluetooth_speaker');
  assert.equal(r.action, 'continue');
  assert.equal(r.private, false);
  assert.equal(m.state.music.playing, true);
  assert.equal(m.state.routePause, null);
  assert.equal(m.resumeAfterRoute().reason, 'no_route_pause');
});

test('有线耳机拔出走暂停策略', () => {
  const m = createAudioFocusManager({ now: () => 0 });
  m.musicStart();
  assert.equal(m.deviceDisconnected('wired_headphone').action, 'pause');
});

// ---------------------------------------------------------------------------
// 事件监听与配置
// ---------------------------------------------------------------------------

test('onEvent 监听能收到每条事件，监听抛错不影响主流程', () => {
  const got = [];
  const m = createAudioFocusManager({ now: () => 0, onEvent: (e) => got.push(e.type) });
  m.musicStart();
  m.playNavPrompt({ id: 'n', durationMs: 100 });
  assert.ok(got.includes('music-start'));
  assert.ok(got.includes('focus-request'));

  const m2 = createAudioFocusManager({
    now: () => 0,
    onEvent: () => { throw new Error('listener boom'); },
  });
  assert.doesNotThrow(() => m2.musicStart());
});

test('自定义 duckLevel 生效', () => {
  const m = createAudioFocusManager({ now: () => 0, duckLevel: 0.05 });
  m.musicStart();
  m.playNavPrompt({ id: 'n' });
  assert.equal(m.state.music.volume, 0.05);
  m.completePrompt();
  assert.equal(m.state.music.volume, 1);
});
