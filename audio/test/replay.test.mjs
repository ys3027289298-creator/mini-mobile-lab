// 同一串焦点申请重放两次：压低与恢复的事件轨迹必须完全一致（反馈的硬性验收）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  replayTwice,
  runCanonicalReplay,
  CANONICAL_SCRIPT,
  EXPECTED,
} from '../bench/replay-focus.mjs';

test('固定焦点脚本重放两次：轨迹逐字段一致', () => {
  const replay = replayTwice();
  assert.equal(replay.identicalTrace, true);
  assert.equal(replay.runs.length, 2);
});

test('固定脚本覆盖全部反馈要点且关键结论符合 EXPECTED', () => {
  const r = runCanonicalReplay();
  assert.equal(r.scriptLength, CANONICAL_SCRIPT.length);

  // 两次提示各压低/恢复一次
  assert.equal(r.tally.duck, EXPECTED.duckCount);
  assert.equal(r.tally.unduck, EXPECTED.unduckCount);
  assert.equal(r.tally.focusRelease, EXPECTED.duckCount);
  assert.deepEqual(r.tally.promptEnd.map((e) => e.source), EXPECTED.promptEndSources);

  // 回调路径在 2600ms 精确结束；计时路径在 4000 + 1000 + 200 = 5200ms 结束
  const cbEnd = r.tally.promptEnd.find((e) => e.id === 'nav-turn-1');
  const timerEnd = r.tally.promptEnd.find((e) => e.id === 'nav-turn-2');
  assert.equal(cbEnd.source, 'callback');
  assert.equal(cbEnd.t, EXPECTED.callbackEndAt);
  assert.equal(timerEnd.source, 'timer');
  assert.equal(timerEnd.t, EXPECTED.timerReleaseAt);

  // 5100ms 的 tick 没有触发释放（余量未到），5200ms 才触发
  const tick5100 = r.opTrace.find((o) => o.at === 5100 && o.op === 'tick');
  const tick5200 = r.opTrace.find((o) => o.at === 5200 && o.op === 'tick');
  assert.match(tick5100.outcome, /fired=\[none\]/);
  assert.match(tick5200.outcome, /fired=\[timer\]/);

  // 来电：记住 12000ms，挂断从 12000ms 继续
  assert.equal(r.tally.callIn, 1);
  assert.equal(r.tally.callEnd, 1);
  assert.equal(r.tally.musicPause[0].reason, 'call');
  assert.equal(r.tally.musicPause[0].positionMs, EXPECTED.callSavedPositionMs);
  assert.equal(r.tally.musicResume[0].positionMs, EXPECTED.callResumePositionMs);

  // 设备拔出：耳机暂停在 15000ms，蓝牙音箱继续
  assert.deepEqual(r.tally.routeLoss.map((e) => e.action), EXPECTED.routeDecisions);
  assert.deepEqual(r.tally.routeLoss.map((e) => e.device), ['bluetooth_headset', 'bluetooth_speaker']);
  const routePause = r.tally.musicPause.find((e) => e.reason === 'device_unplug');
  assert.equal(routePause.positionMs, EXPECTED.routePausePositionMs);
  assert.deepEqual(r.tally.musicPause.map((e) => e.reason), EXPECTED.musicPauseReasons);

  // 最终状态：音乐在 15000ms 继续播放
  assert.equal(r.music.playing, EXPECTED.finalPlaying);
  assert.equal(r.music.positionMs, EXPECTED.finalPositionMs);
  assert.equal(r.music.ducked, false);
  assert.equal(r.holder, 'music');
});

test('两次独立运行（新实例、新时钟）事件轨迹与操作结果一致', () => {
  const a = runCanonicalReplay();
  const b = runCanonicalReplay();
  assert.deepEqual(a.opTrace, b.opTrace);
  assert.deepEqual(a.events, b.events);
  assert.deepEqual(a.tally, b.tally);
  assert.deepEqual(a.finalState, b.finalState);
});

test('焦点申请全部是 transient（导航不再使用独占）', () => {
  const r = runCanonicalReplay();
  assert.equal(r.tally.focusRequest.length, 2);
  for (const req of r.tally.focusRequest) {
    assert.equal(req.kind, 'transient');
    assert.equal(req.duck, 'music');
  }
});
