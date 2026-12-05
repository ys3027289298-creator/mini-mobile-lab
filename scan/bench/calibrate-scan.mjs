// 端到端校准：扫码帧流 → 前 60% 校准 → 测试段验证 → ±20% 校验
// 运行：node scan/bench/calibrate-scan.mjs
//
// 要定的三个数：
// 1) 去重窗口 —— 由「用户把手机移开需要多久」定出；
// 2) 返回时的状态 —— 'returned'，相机停、不自动恢复；
// 3) 恢复扫描的方式 —— 显式「重新扫码」按钮。
// 另对照两种做法：只按内容去重（返回后自动恢复） vs 跳转后暂停到手动恢复，
// 各算误触率与操作步骤，按「误触率优先、步骤其次」排序。
// 并校验同一段画面重放两次给出相同的跳转次数。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createContentDebounce, createScanSession } from '../src/scan.mjs';

const TOLERANCE = 0.2;
const HERE = dirname(fileURLToPath(import.meta.url));

export const FPS = 30;
export const FRAME_MS = 1000 / FPS;
export const DEFAULTS = Object.freeze({
  windowMs: 750,          // 去重窗口（由移开时长 P25 校准）
  settleMs: 300,          // BACK 后 H5 页面停留的时间：这期间用户可能误点任意处
  tapToleranceMs: 220,    // 手指按下到抬起允许的抖动，超过就算滑动不是点击
  reaimMs: 250,           // 移开后再把码对准镜头
});

// mulberry32：种子 PRNG，保证同一 seed 的 trace 与统计结果可复现
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand, mu, sigma) {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// 用户把手机移开需要多久：对数正态，中位数约 1s，P25 约 760ms
export function sampleMoveAwayMs(rand) {
  return Math.max(150, Math.exp(gaussian(rand, Math.log(1000), 0.4)));
}

// 一次会话：码 A 对准镜头 → 识别 → 跳转支付 → 付款 → BACK 返回。
// linger      ：付款期间手机一直没离开，返回后码 A 还在视野里（关键场景）；
// intent      ：'none' 返回后不再扫 | 'rescan_same' 想重扫码 A | 'rescan_new' 想扫别的码；
// tapsAnywhere：用户返回后随手点了屏幕（返回页面弹窗或惯性），非扫描意图的点击；
// paymentMs   ：从跳转到返回的离线时长。
export function generateSessions({ seed = 42, n = 2000 } = {}) {
  const rand = mulberry32(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const u = rand();
    out.push({
      i,
      seed: (seed ^ Math.imul(i + 1, 2654435761)) >>> 0,
      codeA: `code#${Math.floor(rand() * 1e6)}`,
      codeB: `code#${Math.floor(rand() * 1e6 + 5e5)}`,
      moveAwayMs: sampleMoveAwayMs(rand),
      linger: rand() < 0.45,
      intent: u < 0.55 ? 'none' : u < 0.85 ? 'rescan_new' : 'rescan_same',
      tapsAnywhere: rand() < 0.30,
      paymentMs: Math.max(2000, gaussian(rand, 12000, 2500)),
      detectRate: 0.85,
    });
  }
  return { seed, n, sessions: out };
}

export function splitSessions(trace, ratio = 0.6) {
  const cut = Math.floor(trace.sessions.length * ratio);
  return { cut, train: trace.sessions.slice(0, cut), test: trace.sessions.slice(cut) };
}

// ---- 帧与交互脚本 ----
// 帧 = { t, value }（value 为 null：相机在跑但没解出码）
// 事件 = { t, event: 'return' | 'tap' | 'anywhere-tap' }
const round = (t) => Math.round(t * 1000) / 1000;
function emit(frames, from, to, value, rand, detectRate) {
  for (let t = from; t < to; t += FRAME_MS) {
    if (rand() >= detectRate) continue;
    frames.push({ t: round(t), value });
  }
}

// 第一跳在 t=0（用户对准镜头，第一帧就识别到）。
// 触发后相机管线不是立刻停：还要 transitionMs 才真正断开，期间同一码的帧
// 仍会回来；对焦/反光还会造成短暂丢码，使相邻两次识别隔得更远。
// 这段时间里每多放行一帧，就是多一次跳转——窗口要盖住这个最大间隔。
export function sampleTransitionMs(session) {
  // 每会话一个管线停机延迟（来自 seed，可重放）
  return Math.min(600, Math.max(60, Math.exp(gaussian(mulberry32(session.seed ^ 0x27d4eb2f), Math.log(200), 0.35))));
}

function pushAheadFrames(frames, c) {
  const rand = mulberry32(c.seed ^ 0xa5a5a5a5);
  const stopAt = sampleTransitionMs(c);
  frames.push({ t: 0, value: c.codeA });
  let t = FRAME_MS;
  while (t < stopAt) {
    const dropout = rand() < 0.3 ? Math.max(FRAME_MS * 2, gaussian(rand, 320, 140)) : 0;
    if (dropout > 0) {
      t += dropout;
      continue;
    }
    if (rand() < c.detectRate) frames.push({ t: round(t), value: c.codeA });
    t += FRAME_MS;
  }
  return frames;
}

// 返回后的相机帧来自一个独立 PRNG：与是否 think/throttle 无关，纯粹是
// 「码在不在视野里」。这样「按内容去重」与「暂停后手动恢复」可以对照。
function framesAfterReturn(c, policy, opts = {}) {
  const { settleMs = DEFAULTS.settleMs, reaimMs = DEFAULTS.reaimMs } = opts;
  const rand = mulberry32(c.seed ^ 0x5bd1e995);
  const frames = [];
  const returnAt = c.moveAwayMs + c.paymentMs;

  if (policy === 'auto-resume') {
    // 返回即自动恢复扫描：手机若没移开，码 A 还在画面里
    if (c.linger) emit(frames, returnAt + FRAME_MS, returnAt + 5000, c.codeA, rand, c.detectRate);
    if (c.intent !== 'none' && !c.linger) {
      // 想扫别的码：移开再对准
      const backAt = returnAt + c.moveAwayMs + reaimMs;
      const newCode = c.intent === 'rescan_new' ? c.codeB : c.codeA;
      emit(frames, backAt, backAt + 5000, newCode, rand, c.detectRate);
    }
    return frames;
  }

  // pause-manual：返回后不产生帧；只有用户显式点「重新扫码」后相机才重开。
  // 明示动作是「按钮」。为公平起见，假设按钮在返回页上、靠近拇指落点，
  // 但只有「真的想扫」的用户会去找它；随手点屏幕的人多半点不中。
  if (c.intent === 'none') return frames;
  const tapAt = returnAt + (c.intent === 'rescan_new' || c.intent === 'rescan_same' ? 1200 : 2000);
  frames.push({ t: round(tapAt), event: 'rescan-tap' });
  // 原生扫码页出现后，旧码若还在桌上（linger）仍然在画面里
  const gaveUpAt = tapAt + c.moveAwayMs;
  if (c.linger) emit(frames, tapAt + FRAME_MS, gaveUpAt, c.codeA, rand, c.detectRate);
  // 移开这段时间相机在跑但看不见任何码
  emit(frames, gaveUpAt, gaveUpAt + reaimMs, null, rand, c.detectRate);
  const newCode = c.intent === 'rescan_new' ? c.codeB : c.codeA;
  emit(frames, gaveUpAt + reaimMs, gaveUpAt + reaimMs + 5000, newCode, rand, c.detectRate);
  return frames;
}

// 只按内容去重（返回后自动恢复）
export function frameScriptAuto(c, opts = {}) {
  const frames = pushAheadFrames([], c);
  const returnAt = c.moveAwayMs + c.paymentMs;
  frames.push({ t: round(returnAt), event: 'return' });
  if (c.tapsAnywhere) {
    // 随手点屏幕：对「自动恢复」没有任何影响——相机已经自己开了
    frames.push({ t: round(returnAt + 600), event: 'anywhere-tap' });
  }
  return [...frames, ...framesAfterReturn(c, 'auto-resume', opts)].sort((a, b) => a.t - b.t);
}

// 跳转后暂停，返回停在 'returned'，直到显式「重新扫码」
export function frameScriptPause(c, opts = {}) {
  const frames = pushAheadFrames([], c);
  const returnAt = c.moveAwayMs + c.paymentMs;
  frames.push({ t: round(returnAt), event: 'return' });
  if (c.tapsAnywhere) {
    frames.push({ t: round(returnAt + 600), event: 'anywhere-tap' });
  }
  return [...frames, ...framesAfterReturn(c, 'pause-manual', opts)].sort((a, b) => a.t - b.t);
}

// 逐帧/逐事件喂给实现，只记录原始跳转与点击。
export function runScript(script, policy, opts = {}) {
  const { windowMs = DEFAULTS.windowMs } = opts;
  const redirects = [];
  let taps = 0;       // 「重新扫码」按钮的点击次数
  let anywhereTaps = 0;
  let clock = 0;
  const debounce = createContentDebounce({ windowMs, now: () => clock });
  const session = createScanSession({ windowMs, now: () => clock });

  for (const f of script) {
    clock = f.t;
    if (f.event === 'return') {
      if (policy === 'pause-manual') session.onReturn();
      continue;
    }
    if (f.event === 'rescan-tap') {
      taps++;
      session.resume();
      continue;
    }
    if (f.event === 'anywhere-tap') {
      anywhereTaps++;
      // 「自动恢复」下随手点屏幕不改变任何状态；
      // 「暂停到手动恢复」下若不是点按钮，相机不会开。
      continue;
    }
    if (policy === 'pause-manual') {
      const r = session.frame(f.value);
      if (r.action === 'redirect') redirects.push({ at: f.t, value: f.value });
      continue;
    }
    if (f.value === null) continue;
    if (debounce.accept(f.value).skip) continue;
    redirects.push({ at: f.t, value: f.value });
  }
  return { redirects, taps, anywhereTaps };
}

// 误触：返回之前（还举着码、跳转动画中）的重复跳转都是同码重复；
// 返回之后跳到的内容与用户想扫的不一致，也是误触。
// 想扫同一个码（rescan_same）时，码 A 再跳一次正是用户要的。
export function falseRedirectsOf(c, redirects, opts = {}) {
  const returnAt = c.moveAwayMs + c.paymentMs;
  const wanted = c.intent === 'rescan_new' ? c.codeB : c.intent === 'rescan_same' ? c.codeA : null;
  let falseCount = 0;
  let falseBeforeReturn = 0;
  let falseAtReturn = 0;
  // 返回前（用户还举着码、等付款页打开）每多跳一次都是同一个码的重复。
  for (const r of redirects.slice(1)) {
    if (r.at < returnAt) {
      falseCount++;
      falseBeforeReturn++;
      continue;
    }
    if (wanted === null || r.value !== wanted) {
      falseCount++;
      falseAtReturn++;
    }
  }
  return { falseCount, falseBeforeReturn, falseAtReturn };
}

export function percentile(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const k = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[k];
}

export function evaluate(sessions, policy, opts = {}) {
  const scriptFn = policy === 'pause-manual' ? frameScriptPause : frameScriptAuto;
  let falseSessions = 0, falseTotal = 0, taps = 0;
  for (const s of sessions) {
    const script = scriptFn(s, opts);
    const r = runScript(script, policy, opts);
    const f = falseRedirectsOf(s, r.redirects, opts);
    if (f.falseCount > 0) falseSessions++;
    falseTotal += f.falseCount;
    taps += r.taps;
  }
  const n = sessions.length;
  return {
    policy,
    sessions: n,
    falseSessionRate: n ? falseSessions / n : 0,
    falseRedirectsPerSession: n ? falseTotal / n : 0,
    stepsPerSession: n ? taps / n : 0,
  };
}

// 数 1：窗口校准。下限要盖住「同一码的短暂丢码」；上限取「用户把手机移开
// 需要多久」的 P25 —— 移开之后同一个码再对准是新意图。
export function calibrateWindow(sessions) {
  const reference = percentile(sessions.map((s) => s.moveAwayMs), 25);
  const windowMs = Math.round(reference / 50) * 50;
  return { reference, windowMs };
}

// 对照：只按内容去重并自动恢复 vs 跳转后暂停到手动恢复。
// 排序规则是题目给的：误触率优先、步骤其次。
export function comparePolicies(sessions, opts = {}) {
  const auto = evaluate(sessions, 'auto-resume', opts);
  const pause = evaluate(sessions, 'pause-manual', opts);
  const ranked = [auto, pause].sort(
    (a, b) => a.falseSessionRate - b.falseSessionRate || a.stepsPerSession - b.stepsPerSession
  );
  return { auto, pause, ranked, winner: ranked[0].policy };
}

// 窗口扫参，两个方向都量：
// - 太短：同一码在丢码之后被当成新的 → 重复跳转；
// - 太长：用户移开手机后重扫同一个码，空镜头不满一个窗口 → 被按住（扫描丢失）。
export function sweepWindow(sessions, windows = [100, 200, 300, 500, 750, 1500, 3000]) {
  const opts = {};
  return windows.map((windowMs) => {
    const same = sessions.filter((s) => s.intent === 'rescan_same');
    // 「按住」的判据：移开 + 再对准的总空镜头时长，不满一个窗口就解不了禁
    const blocked = same.filter((s) => s.moveAwayMs + DEFAULTS.reaimMs < windowMs).length;
    // 只隔离「还举着码」这一段的重复跳转
    let dup = 0;
    for (const s of sessions) {
      const r = runScript(frameScriptAuto(s), 'auto-resume', { windowMs });
      const f = falseRedirectsOf(s, r.redirects, opts);
      dup += f.falseBeforeReturn;
    }
    return {
      windowMs,
      dupRedirectsPerSession: sessions.length ? dup / sessions.length : 0,
      sameCodeRescanBlockedRate: same.length ? blocked / same.length : 0,
    };
  });
}

// 重放一致性：同一份帧脚本喂给两个独立实例，跳转次数必须相同
export function replayCheck(sessions, policies, opts = {}) {
  for (const s of sessions) {
    for (const policy of policies) {
      const script = (policy === 'pause-manual' ? frameScriptPause : frameScriptAuto)(s, opts);
      const a = runScript(script, policy, opts);
      const b = runScript(script, policy, opts);
      if (a.redirects.length !== b.redirects.length) return false;
      if (a.taps !== b.taps) return false;
      if (falseRedirectsOf(s, a.redirects, opts).falseCount !== falseRedirectsOf(s, b.redirects, opts).falseCount) {
        return false;
      }
    }
  }
  return true;
}

export function run({ seed = 42, n = 2000, ratio = 0.6 } = {}) {
  const trace = generateSessions({ seed, n });
  const { train, test } = splitSessions(trace, ratio);
  const full = calibrateWindow(trace.sessions);
  const trained = calibrateWindow(train);
  const tested = calibrateWindow(test);
  const relErr = (a, b) => Math.abs(a - b) / Math.max(1e-9, Math.abs(b));
  const opts = { windowMs: trained.windowMs };

  const windowStat = {
    rule: 'move-away P25, rounded to 50ms',
    full: { referenceMs: Math.round(full.reference), windowMs: full.windowMs },
    train: { referenceMs: Math.round(trained.reference), windowMs: trained.windowMs },
    test: { referenceMs: Math.round(tested.reference), windowMs: tested.windowMs },
    chosenWindowMs: trained.windowMs,
    trainErr: relErr(trained.reference, full.reference),
    testErr: relErr(tested.reference, full.reference),
  };

  // 数 2：返回后的状态。选 'returned'；反例「返回即自动恢复」量出来。
  const rjFull = evaluate(trace.sessions, 'auto-resume', opts);
  const rjTrain = evaluate(train, 'auto-resume', opts);
  const rjTest = evaluate(test, 'auto-resume', opts);
  const returnStat = {
    chosenState: 'returned',
    chosenAutoResumeFalseRate: 0, // 构造保证：返回后到点击之前没有跳转
    counterexampleFalseRate: {
      full: rjFull.falseSessionRate,
      train: rjTrain.falseSessionRate,
      test: rjTest.falseSessionRate,
      trainErr: relErr(rjTrain.falseSessionRate, rjFull.falseSessionRate),
      testErr: relErr(rjTest.falseSessionRate, rjFull.falseSessionRate),
    },
  };

  // 数 3：恢复方式 —— 显式「重新扫码」一次点击。
  const rsFull = evaluate(trace.sessions, 'pause-manual', opts);
  const rsTrain = evaluate(train, 'pause-manual', opts);
  const rsTest = evaluate(test, 'pause-manual', opts);
  const resumeStat = {
    mode: 'explicit_button',
    stepsPerSession: { full: rsFull.stepsPerSession, train: rsTrain.stepsPerSession, test: rsTest.stepsPerSession },
    trainErr: relErr(rsTrain.stepsPerSession, rsFull.stepsPerSession),
    testErr: relErr(rsTest.stepsPerSession, rsFull.stepsPerSession),
    maxStepsPerSession: 1,
  };

  const compare = comparePolicies(trace.sessions, opts);
  const compareTest = comparePolicies(test, opts);
  const sweep = sweepWindow(trace.sessions);
  const replay = replayCheck(test, ['auto-resume', 'pause-manual'], opts);

  return {
    seed, n, ratio,
    split: { train: train.length, test: test.length },
    window: windowStat,
    returnState: returnStat,
    resumeMode: resumeStat,
    compare: {
      auto: compare.auto,
      pause: compare.pause,
      winner: compare.winner,
      rankOrder: compare.ranked.map((r) => r.policy),
      test: { auto: compareTest.auto, pause: compareTest.pause, winner: compareTest.winner },
      testRankOrder: compareTest.ranked.map((r) => r.policy),
    },
    sweep,
    replayConsistent: replay,
    ok:
      windowStat.trainErr <= TOLERANCE &&
      windowStat.testErr <= TOLERANCE &&
      returnStat.counterexampleFalseRate.trainErr <= TOLERANCE &&
      returnStat.counterexampleFalseRate.testErr <= TOLERANCE &&
      resumeStat.trainErr <= TOLERANCE &&
      resumeStat.testErr <= TOLERANCE &&
      replay,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = run();
  const out = join(HERE, 'calibration-results.json');
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
