// 音频焦点：固定操作串 + 确定性重放。
//
// 运行：node audio/bench/replay-focus.mjs
//   同一串焦点申请/中断/设备事件重放两次，压低与恢复的完整事件轨迹必须一致。
//
// 场景覆盖反馈里的全部要点：
//   1. 导航提示申请“短暂独占”，音乐被压低而不是停止；
//   2. 有播完回调时，在播放完毕的瞬间释放焦点，音乐恢复；
//   3. 没有回调时按“预估时长 + 200ms 余量”计时，公式为
//      剩余占用 = 提示时长 + 余量 - 已播放进度；不到释放点仍压低，到点恢复；
//   4. 来电是系统级中断：暂停音乐并在应用内记住位置，挂断后从原位置继续；
//   5. 耳机（私密设备）拔出 -> 暂停并记住位置；蓝牙音箱（共享设备）断开 -> 继续；
//   6. 同一串脚本跑两遍，事件轨迹逐字段相同（无墙钟、无随机、无共享可变状态）。
//
// 时间单位 ms，全部走手动虚拟时钟。

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAudioFocusManager,
  compareFocusStrategies,
  remainingHoldMs,
  RELEASE_MARGIN_MS,
} from '../src/audio.mjs';

// 手动虚拟时钟：管理器只通过 now() 读时间，释放由 runner 在推进后调用 tick()。
export function createManualClock(start = 0) {
  let nowMs = start;
  return {
    now: () => nowMs,
    set(ms) {
      nowMs = Math.max(0, Number(ms) || 0);
      return nowMs;
    },
    advance(ms) {
      nowMs += Math.max(0, Number(ms) || 0);
      return nowMs;
    },
  };
}

// 固定操作脚本：at 是相对场景起点的毫秒偏移。
export const CANONICAL_SCRIPT = [
  // 音乐开始播放，持有长焦点，初始位置 0。
  { at: 0, op: 'music-start', positionMs: 0 },

  // 提示 1：播放器带播完回调。预估 3000ms，实际在 2600ms 回调播完，
  // 以回调为准精确释放（不走计时）。
  { at: 1000, op: 'prompt-callback', id: 'nav-turn-1', durationMs: 3000 },
  { at: 2600, op: 'prompt-callback-end', id: 'nav-turn-1' },

  // 提示 2：播放器没有回调，预估 1000ms + 默认 200ms 余量 -> 释放点 5200。
  { at: 4000, op: 'prompt-timer', id: 'nav-turn-2', durationMs: 1000 },
  { at: 5100, op: 'tick' }, // 距释放点还差 100ms：音乐必须仍处于压低状态
  { at: 5200, op: 'tick' }, // 到点：释放焦点并恢复

  // 来电：应用内记录音乐进度 12000ms；来电暂停，挂断后从 12000ms 继续。
  { at: 6000, op: 'report-position', positionMs: 12000 },
  { at: 6100, op: 'call-in' },
  { at: 9000, op: 'call-end' },

  // 蓝牙耳机（私密设备）拔出：路由切扬声器前先暂停，位置停在 15000ms；
  // 之后显式恢复（重连或用户继续），从 15000ms 接着播。
  { at: 10000, op: 'report-position', positionMs: 15000 },
  { at: 10100, op: 'device-out', device: 'bluetooth_headset' },
  { at: 10300, op: 'route-resume' },

  // 蓝牙音箱（共享设备）断开：切回手机扬声器也继续播放。
  { at: 10500, op: 'device-out', device: 'bluetooth_speaker' },

  // 排水：推进到足够远的终点，确保没有遗留定时器/状态。
  { at: 20000, op: 'tick' },
];

export const DRAIN_HORIZON_MS = 20000;

// 脚本固定后应得到的关键结论，测试与验证脚本直接核对。
export const EXPECTED = Object.freeze({
  duckCount: 2,
  unduckCount: 2,
  promptEndSources: ['callback', 'timer'],
  callbackEndAt: 2600,
  timerReleaseAt: 5200,
  callSavedPositionMs: 12000,
  callResumePositionMs: 12000,
  routePausePositionMs: 15000,
  routeDecisions: ['pause', 'continue'],
  musicPauseReasons: ['call', 'device_unplug'],
  finalPlaying: true,
  finalPositionMs: 15000,
  identicalTrace: true,
});

function tallyFromEvents(events) {
  const tally = {
    duck: 0,
    unduck: 0,
    promptEnd: [],
    callIn: 0,
    callEnd: 0,
    routeLoss: [],
    musicPause: [],
    musicResume: [],
    focusRequest: [],
    focusRelease: 0,
  };
  for (const e of events) {
    switch (e.type) {
      case 'duck': tally.duck += 1; break;
      case 'unduck': tally.unduck += 1; break;
      case 'prompt-end': tally.promptEnd.push({ id: e.id, source: e.source, t: e.t }); break;
      case 'focus-request': tally.focusRequest.push({ id: e.id, kind: e.kind, duck: e.duck }); break;
      case 'focus-release': tally.focusRelease += 1; break;
      case 'call-in': tally.callIn += 1; break;
      case 'call-end': tally.callEnd += 1; break;
      case 'route-loss': tally.routeLoss.push({ device: e.device?.kind, action: e.action, private: e.private }); break;
      case 'music-pause': tally.musicPause.push({ reason: e.reason, positionMs: e.positionMs, t: e.t }); break;
      case 'music-resume': tally.musicResume.push({ positionMs: e.positionMs, t: e.t }); break;
      default: break;
    }
  }
  return tally;
}

export function runCanonicalReplay({ script = CANONICAL_SCRIPT, marginMs = RELEASE_MARGIN_MS } = {}) {
  const clock = createManualClock(0);
  const manager = createAudioFocusManager({ now: clock.now, marginMs });
  // 每个回调型提示配一个假播放器，脚本用 prompt-callback-end 触发它的播完回调。
  const players = new Map();
  const opTrace = [];

  for (const op of script) {
    clock.set(op.at);
    let outcome;
    switch (op.op) {
      case 'music-start': {
        const r = manager.musicStart({ positionMs: op.positionMs ?? 0 });
        outcome = `music-start position=${r.music.positionMs}`;
        break;
      }
      case 'report-position': {
        const r = manager.reportPosition(op.positionMs);
        outcome = `report-position ${r.positionMs}`;
        break;
      }
      case 'prompt-callback': {
        const player = { onEnded(cb) { this._endedCallback = cb; } };
        players.set(op.id, player);
        const r = manager.playNavPrompt({ id: op.id, durationMs: op.durationMs ?? 3000, player });
        outcome = `play-nav-prompt completion=${r.completion}`;
        break;
      }
      case 'prompt-callback-end': {
        const player = players.get(op.id);
        if (player?._endedCallback) player._endedCallback();
        outcome = 'player-ended-callback';
        break;
      }
      case 'prompt-timer': {
        const r = manager.playNavPrompt({ id: op.id, durationMs: op.durationMs ?? 1000 });
        outcome = `play-nav-prompt completion=${r.completion} releaseAt=${r.releaseAt}`;
        break;
      }
      case 'tick': {
        const r = manager.tick();
        outcome = `tick fired=[${r.fired.map((f) => f.source).join(',') || 'none'}]`;
        break;
      }
      case 'call-in': {
        const r = manager.callIncoming(op.payload ?? {});
        outcome = `call-in action=${r.action} saved=${r.savedPositionMs}`;
        break;
      }
      case 'call-end': {
        const r = manager.callEnded();
        outcome = `call-end action=${r.action} position=${r.positionMs ?? r.position}`;
        break;
      }
      case 'device-out': {
        const r = manager.deviceDisconnected(op.device);
        outcome = `device-out ${op.device} -> ${r.action}`;
        break;
      }
      case 'route-resume': {
        const r = manager.resumeAfterRoute();
        outcome = `route-resume action=${r.action} position=${r.positionMs}`;
        break;
      }
      default:
        throw new Error(`canonical replay: unknown op "${op.op}"`);
    }
    opTrace.push({ at: clock.now(), op: op.op, id: op.id ?? null, outcome });
  }

  // 排水终点再 tick 一次，语义上让所有到期处理走完。
  clock.set(DRAIN_HORIZON_MS);
  manager.tick();

  const events = manager.events;
  const tally = tallyFromEvents(events);
  const state = manager.state;

  return {
    scriptLength: script.length,
    opTrace,
    events,
    tally,
    finalState: state,
    music: state.music,
    holder: state.holder,
  };
}

// 同一串脚本跑两次，序列化关键状态后逐字段比对。
export function replayTwice(options) {
  const a = runCanonicalReplay(options);
  const b = runCanonicalReplay(options);
  const strip = (r) => JSON.stringify({ opTrace: r.opTrace, events: r.events, tally: r.tally, finalState: r.finalState });
  return {
    runs: [a, b],
    identicalTrace: strip(a) === strip(b),
  };
}

// 把 EXPECTED 的关键结论逐条核对；任何一条不符都抛错，让直接运行的退出码非 0。
export function assertExpectations(run, expected = EXPECTED) {
  const assert = (cond, message) => { if (!cond) throw new Error(`expectation failed: ${message}`); };
  assert(run.tally.duck === expected.duckCount, `duck count ${run.tally.duck} != ${expected.duckCount}`);
  assert(run.tally.unduck === expected.unduckCount, `unduck count ${run.tally.unduck} != ${expected.unduckCount}`);
  assert(
    JSON.stringify(run.tally.promptEnd.map((e) => e.source)) === JSON.stringify(expected.promptEndSources),
    `prompt end sources ${JSON.stringify(run.tally.promptEnd.map((e) => e.source))} != ${JSON.stringify(expected.promptEndSources)}`,
  );
  const cb = run.tally.promptEnd.find((e) => e.id === 'nav-turn-1');
  const timer = run.tally.promptEnd.find((e) => e.id === 'nav-turn-2');
  assert(cb && cb.source === 'callback' && cb.t === expected.callbackEndAt, 'callback prompt ended at 2600');
  assert(timer && timer.source === 'timer' && timer.t === expected.timerReleaseAt, 'timer prompt released at 5200');
  assert(run.tally.musicPause[0]?.positionMs === expected.callSavedPositionMs, 'call saved position 12000');
  assert(run.tally.musicResume[0]?.positionMs === expected.callResumePositionMs, 'call resume position 12000');
  assert(
    JSON.stringify(run.tally.routeLoss.map((e) => e.action)) === JSON.stringify(expected.routeDecisions),
    `route decisions ${JSON.stringify(run.tally.routeLoss.map((e) => e.action))}`,
  );
  assert(
    JSON.stringify(run.tally.musicPause.map((e) => e.reason)) === JSON.stringify(expected.musicPauseReasons),
    `pause reasons ${JSON.stringify(run.tally.musicPause.map((e) => e.reason))}`,
  );
  assert(run.music.playing === expected.finalPlaying, 'final music playing');
  assert(run.music.positionMs === expected.finalPositionMs, `final position ${run.music.positionMs} != ${expected.finalPositionMs}`);
}

function eventLine(e) {
  const detail = [];
  if (e.kind) detail.push(`kind=${e.kind}`);
  if (e.action) detail.push(`action=${e.action}`);
  if (e.source) detail.push(`source=${e.source}`);
  if (e.positionMs !== undefined) detail.push(`pos=${e.positionMs}`);
  if (e.savedPositionMs !== undefined) detail.push(`saved=${e.savedPositionMs}`);
  if (e.to !== undefined) detail.push(`vol=${e.to}`);
  if (e.device?.kind) detail.push(`device=${e.device.kind}`);
  if (e.private !== undefined) detail.push(`private=${e.private}`);
  if (e.reason) detail.push(`reason=${e.reason}`);
  return `${String(e.t).padStart(6)} ${e.type}${detail.length ? `  ${detail.join(' ')}` : ''}`;
}

function main() {
  const replay = replayTwice();
  const run = replay.runs[0];
  // 硬性核对固定脚本的关键结论；不符会抛错并以非零退出码结束。
  assertExpectations(run);
  const strategies = compareFocusStrategies(['nav-a', 'nav-b', 'nav-c']);
  const formula = remainingHoldMs({ durationMs: 5000, marginMs: RELEASE_MARGIN_MS, playedMs: 1200 });

  console.log('== audio focus canonical replay (run #1 timeline) ==');
  for (const e of run.events) console.log(eventLine(e));
  console.log('');
  console.log(`formula remainingHold(5000 + ${RELEASE_MARGIN_MS} - 1200) = ${formula} ms`);
  console.log('strategy comparison (3 prompts):');
  console.log(`  exclusive     stops=${strategies.exclusive.stops} recovered=${strategies.exclusive.recovered}`);
  console.log(`  transientDuck ducks=${strategies.transientDuck.ducks} recovered=${strategies.transientDuck.recovered} stops=${strategies.transientDuck.stops}`);
  console.log(`  mix           maskingRisk rounds=${strategies.mix.rounds.filter((r) => r.maskingRisk).length}`);
  console.log(`replayConsistent: ${replay.identicalTrace}`);
  console.log('expectations: all EXPECTED checks passed');

  const report = {
    generatedAt: new Date().toISOString(),
    replayConsistent: replay.identicalTrace,
    expectationsPassed: true,
    expected: EXPECTED,
    formulaDemo: { durationMs: 5000, marginMs: RELEASE_MARGIN_MS, playedMs: 1200, remainingMs: formula },
    tally: run.tally,
    opTrace: run.opTrace,
    timeline: run.events,
    strategySummary: {
      exclusive: { stops: strategies.exclusive.stops, musicStoppedRepeatedly: strategies.exclusive.musicStoppedRepeatedly },
      transientDuck: { ducks: strategies.transientDuck.ducks, recovered: strategies.transientDuck.recovered, stops: strategies.transientDuck.stops },
      mix: { prompts: strategies.mix.prompts, maskingRisk: true },
    },
    finalState: run.finalState,
  };

  const outPath = resolve(dirname(fileURLToPath(import.meta.url)), 'focus-replay-results.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`wrote ${outPath}`);

  if (!replay.identicalTrace) {
    console.error('replay mismatch: two runs produced different traces');
    process.exitCode = 1;
  }
}

const isMain = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
