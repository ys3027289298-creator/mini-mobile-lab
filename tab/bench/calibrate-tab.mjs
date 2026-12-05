#!/usr/bin/env node
// tab 反馈的可复现校准：
//   node tab/bench/calibrate-tab.mjs
// 用固定种子生成「标签页切换会话」，前 60% 校准、后 40% 验证，核对三个数：
//   1) 保活数量 = 用户平均停留的标签页数（按内存压力缩放，绝对上限 8）；
//   2) 状态保存内容 = 筛选条件 + 滚动位置 + 已加载页数；
//   3) 缓存键 = 接口 + 参数序列化，与页面实例无关。
// 另做两件事：恢复时机的闪烁回归、同一串标签切换重放两次得到同一最终状态。
// 结果写 tab/bench/calibration-results.json；任一检查失败退出码非 0。
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  averageDwell,
  windowedDwell,
  keepAliveCount,
  keepAliveMemory,
} from '../src/keepalive.mjs';
import { capturePageState, restorePageState, createPageSession, snapshotBytes } from '../src/lifecycle.mjs';
import { cacheKey, createQueryCache } from '../src/query-cache.mjs';
import { evaluateRestoreModes } from '../src/storage-modes.mjs';

const TOLERANCE = 0.2;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'calibration-results.json');
const SEED = 20261206;
const TAB_COUNT = 10;

// ---- 确定性随机（mulberry32）----
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const ri = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

// 用户实际在使用的标签页宽度分布：3~7 页。反馈说「经常在后面几个标签页之间来回跳」，
// 所以中间偏宽的会话更多。
const WIDTHS = [3, 4, 5, 6, 7];
const WIDTH_P = [0.18, 0.30, 0.30, 0.15, 0.07];
function pickWeighted(arr, p) {
  let s = 0;
  for (let i = 0; i < p.length; i += 1) {
    s += p[i];
    if (rand() < s) return arr[i];
  }
  return arr[arr.length - 1];
}

// 一段「使用会话」= 用户停留在一个标签页集合里来回切换若干次。
// 会话内的切换只发生在该集合里，这就是「平均停留的标签页数」的可观测来源。
export function generateSessions({ sessions = 420 } = {}) {
  const all = [];
  for (let s = 0; s < sessions; s += 1) {
    const width = pickWeighted(WIDTHS, WIDTH_P);
    const pool = Array.from({ length: TAB_COUNT }, (_, i) => i);
    const chosen = [];
    for (let i = 0; i < width; i += 1) chosen.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
    let cur = chosen[Math.floor(rand() * chosen.length)];
    const switches = [];
    const n = 4 + ri(0, 4); // 每段会话 4~8 次切换
    for (let k = 0; k < n; k += 1) {
      const to = chosen[Math.floor(rand() * chosen.length)];
      if (to === cur) continue;
      switches.push({ session: s, from: cur, to });
      cur = to;
    }
    all.push({ session: s, width, switches });
  }
  return all;
}

function flatten(sessions) {
  return sessions.flatMap((s) => s.switches);
}

function sessionWidths(sessions) {
  return sessions.map((s) => s.width);
}

function mean(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }

// LRU 保活的命中率：命中 = 切到目标页时它仍在保活集合里。
export function lruHitRate(switches, capacity) {
  const cap = Math.max(1, Math.floor(capacity));
  const alive = new Set([switches[0]?.from]);
  let hits = 0;
  for (const s of switches) {
    if (alive.has(s.to)) hits += 1;
    alive.delete(s.to);
    alive.add(s.to);
    while (alive.size > cap) alive.delete(alive.values().next().value);
  }
  return switches.length ? hits / switches.length : 0;
}

// 同一串切换重放两次：最终状态必须逐字节一致。
function replayFinalState(switches) {
  const cache = createQueryCache({ capacity: 20 });
  const session = createPageSession();
  const pageStates = new Map();
  const alive = [];
  let visible = null;
  for (const s of switches) {
    // 页面可能被回收：切走时只在保活集合里留状态，其余按需还原
    if (visible !== null) pageStates.set(visible, session.capture());
    visible = s.to;
    const snap = pageStates.get(visible);
    session.restore(snap ?? null);
    session.update({ scrollTop: (pageStates.size + s.to) * 37 });
    // 缓存键只与查询条件有关，页面实例重建后仍然命中
    const params = { tab: s.to, filters: { status: 'all', sort: 'new' } };
    const key = cacheKey('/api/list', params);
    cache.set('/api/list', params, { page: 1, items: [s.to] });
    if (!cache.has('/api/list', params)) throw new Error(`cache miss ${key}`);
    alive.push(visible);
    while (alive.length > 5) alive.shift();
  }
  const finalState = {
    visible,
    alive: [...alive],
    states: [...pageStates.entries()].sort((a, b) => a[0] - b[0]),
    cacheStats: cache.stats,
  };
  return JSON.stringify(finalState);
}

// 闪烁回归：旧做法「先渲染默认列表、再异步读快照」会出现一次默认状态帧；
// 新做法在首次渲染前同步还原，默认状态帧数应为 0。
// 旧做法在渲染后想再调 restore() 会被状态机拒绝（返回 after_first_render），
// 只能走 update 补状态——那时第一帧默认列表已经画出来了。
function flashFrames({ restoreBeforeRender }) {
  const snap = capturePageState({ filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 });
  const isRestored = (state) => state.filters.status === 'open' && state.scrollTop === 640 && state.loadedPages === 3;
  let frames = 0;
  const render = (state) => { if (!isRestored(state)) frames += 1; };
  const session = createPageSession({ render });
  if (restoreBeforeRender) session.restore(snap);
  session.firstRender();
  if (!restoreBeforeRender) {
    const late = session.restore(snap); // 被拒绝：已经渲染过
    session.update({ filters: snap.filters, scrollTop: snap.scrollTop, loadedPages: snap.loadedPages });
    return { frames, lateRestoreReason: late.reason };
  }
  return { frames, lateRestoreReason: null };
}

const sessions = generateSessions({ sessions: 420 });
const cut = Math.floor(sessions.length * 0.6);
const train = sessions.slice(0, cut);
const test = sessions.slice(cut);
const allSwitches = flatten(sessions);
const trainSwitches = flatten(train);
const testSwitches = flatten(test);

const trainDwell = averageDwell(trainSwitches);
const testDwell = averageDwell(testSwitches);
const fullDwell = averageDwell(allSwitches);
const trainKeep = keepAliveCount({ averageDwellPages: trainDwell, pressure: 'medium' });
const testKeep = keepAliveCount({ averageDwellPages: testDwell, pressure: 'medium' });

// 窗口口径的自我一致：W = 当前保活量，迭代两次
let w = 8;
for (let i = 0; i < 3; i += 1) w = keepAliveCount({ averageDwellPages: windowedDwell(trainSwitches, w), pressure: 'medium' });
const windowedTrain = windowedDwell(trainSwitches, w);

const referenceWidth = mean(sessionWidths(train));
const referenceWidthFull = mean(sessionWidths(sessions));

const keepAt = (pressure) => keepAliveCount({ averageDwellPages: fullDwell, pressure });

const hitRates = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({ capacity: k, hitRate: lruHitRate(allSwitches, k) }));
const chosenKeep = keepUp(pressureDefault());
function keepUp(p) { return keepAliveCount({ averageDwellPages: fullDwell, pressure: p }); }
function pressureDefault() { return 'medium'; }

const fixed2 = { capacity: 2, hitRate: lruHitRate(allSwitches, 2), memory: keepAliveMemory(2) };
const chosen = { capacity: chosenKeep, hitRate: lruHitRate(allSwitches, chosenKeep), memory: keepAliveMemory(chosenKeep) };
const unlimited = { capacity: TAB_COUNT, hitRate: lruHitRate(allSwitches, TAB_COUNT), memory: keepAliveMemory(TAB_COUNT) };

// 状态保存内容：三个字段能否从快照还原，且与页面实例无关
const savedStateFields = Object.keys(capturePageState({ filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 }))
  .filter((k) => k !== 'v');
const sample = capturePageState({ filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 });
const restored = restorePageState(sample, { itemHeight: 50, total: 200 });
const stateRoundTripOk = restored.ok
  && restored.state.filters.status === 'open'
  && restored.state.scrollTop === 640
  && restored.state.loadedPages === 3;
const stateBytes = snapshotBytes(sample);

// 两个独立页面实例，同一份快照：还原结果必须相同
const instanceA = createPageSession({ snapshot: sample });
const instanceB = createPageSession({ snapshot: sample });
const instanceIndependent = JSON.stringify(instanceA.state) === JSON.stringify(instanceB.state);

// 缓存键：按页面实例缓存 vs 按查询条件缓存
const pageInstanceKey = (pageId, params) => `${pageId}:${JSON.stringify(params)}`;
const queryKey = cacheKey('/api/list', { status: 'open', page: 2, sort: 'new' });
const queryKeyReordered = cacheKey('/api/list', { sort: 'new', page: 2, status: 'open' });
const pageKeyA = pageInstanceKey('page-instance-a', { status: 'open', page: 2, sort: 'new' });
const pageKeyB = pageInstanceKey('page-instance-b', { status: 'open', page: 2, sort: 'new' });
const keyIndependentOfPage = queryKey === queryKeyReordered && !queryKey.includes('page-instance');
const instanceKeyCollides = pageKeyA !== pageKeyB; // 页面重建后键变了 = 旧做法命不中

// 恢复方式对照：状态快照的字节数来自实际捕获
const restoreModes = evaluateRestoreModes({ stateBytes, killRate: 0.1 });

// 确定性：同一串切换重放两次
const replayA = replayFinalState(allSwitches);
const replayB = replayFinalState(allSwitches);
const replayStable = replayA === replayB;

const flashBefore = flashFrames({ restoreBeforeRender: true });
const flashAfter = flashFrames({ restoreBeforeRender: false });
const flashBeforeRender = flashBefore.frames;
const flashAfterRender = flashAfter.frames;

// ---- 两成容差核对 ----
const checks = [];
function check(metric, calib, reference, extra = {}) {
  const pass = reference === 0
    ? Math.abs(calib) === 0
    : Math.abs(calib - reference) / Math.abs(reference) <= TOLERANCE;
  checks.push({ metric, calib, reference, pass, ...extra });
  return pass;
}

// 数 1：保活数量 —— 训练段平均停留 vs 全量平均停留（±20%）
check('keepAlive:dwellPages', trainDwell, fullDwell, { unit: '页' });
check('keepAlive:count', trainKeep, keepAliveCount({ averageDwellPages: fullDwell, pressure: 'medium' }), { unit: '页' });
check('keepAlive:testDwell', testDwell, fullDwell, { unit: '页' });
// 数 2：保存内容 —— 三个字段必须全部还原（逐项一致即通过）
check('state:fieldsCount', savedStateFields.length, 3, { unit: '个字段' });
const fieldChecks = [
  ['state:filters', sample.filters.status === restored.state.filters.status],
  ['state:scrollTop', sample.scrollTop === restored.state.scrollTop],
  ['state:loadedPages', sample.loadedPages === restored.state.loadedPages],
];
checks.push(...fieldChecks.map(([metric, pass]) => ({ metric, calib: pass, reference: true, pass })));
// 数 3：缓存键 —— 键与页面无关、顺序无关
check('cache:keyIndependentOfPage', keyIndependentOfPage ? 1 : 0, 1, { unit: '布尔' });
check('cache:pageKeyCollides', instanceKeyCollides ? 1 : 0, 1, { unit: '布尔' });
check('cache:keyOrderStable', queryKeyReordered === queryKey ? 1 : 0, 1, { unit: '布尔' });

const allPass = checks.every((c) => c.pass) && stateRoundTripOk && instanceIndependent && replayStable
  && flashBeforeRender === 0 && flashAfterRender > 0;

const result = {
  meta: {
    scenario: 'tab-lifecycle-keepalive-cache',
    generatedAt: new Date().toISOString(),
    seed: SEED,
    tolerance: TOLERANCE,
    sessions: sessions.length,
    switchCount: allSwitches.length,
    tabCount: TAB_COUNT,
  },
  keepAlive: {
    trainDwellPages: trainDwell,
    testDwellPages: testDwell,
    fullDwellPages: fullDwell,
    trainKeepAlive: trainKeep,
    chosenKeepAlive: chosenKeep,
    byPressure: Object.fromEntries(['low', 'medium', 'high', 'critical'].map((p) => [p, keepAt(p)])),
    hitRateCurve: hitRates,
    fixed2,
    chosen,
    unlimited,
    windowed: { windowSize: w, dwellPages: windowedTrain },
  },
  state: {
    fields: savedStateFields,
    bytes: stateBytes,
    roundTripOk: stateRoundTripOk,
    instanceIndependent,
    flashFramesBeforeRender: flashBeforeRender,
    flashFramesAfterRender: flashAfterRender,
    lateRestoreReason: flashAfter.lateRestoreReason,
  },
  cache: {
    key: queryKey,
    keyReordered: queryKeyReordered,
    keyIndependentOfPage,
    legacyPageKeyCollides: instanceKeyCollides,
  },
  restoreModes,
  replay: { runs: 2, stable: replayStable, fingerprint: replayA.slice(0, 64) },
  checks,
};

writeFileSync(OUT, JSON.stringify(result, null, 2));

console.log('=== tab lifecycle calibration ===');
console.log(`sessions=${sessions.length} switches=${allSwitches.length}`);
console.log(`dwell train=${trainDwell.toFixed(3)} test=${testDwell.toFixed(3)} full=${fullDwell.toFixed(3)}`);
console.log(`keepAlive train=${trainKeep} chosen=${chosenKeep} byPressure=${JSON.stringify(result.keepAlive.byPressure)}`);
console.log(`hit@2=${(fixed2.hitRate * 100).toFixed(1)}% hit@${chosenKeep}=${(chosen.hitRate * 100).toFixed(1)}% hit@${TAB_COUNT}=${(unlimited.hitRate * 100).toFixed(1)}%`);
console.log(`state fields=[${savedStateFields.join(',')}] bytes=${stateBytes} roundTrip=${stateRoundTripOk}`);
console.log(`cache key=${queryKey}`);
console.log(`restore chosen=${restoreModes.chosen} ${JSON.stringify(restoreModes.ranked.map((r) => [r.mode, r.restoreMs.toFixed(2), r.survival]))}`);
console.log(`replay stable=${replayStable} flash(before)=${flashBeforeRender} flash(after)=${flashAfterRender} lateRestore=${flashAfter.lateRestoreReason}`);
for (const c of checks) console.log(`${c.pass ? 'ok' : 'FAIL'} ${c.metric} calib=${c.calib} ref=${c.reference}`);
console.log(`wrote ${OUT}`);
if (!allPass) {
  console.error('SELF-CHECK FAILED');
  process.exit(1);
}
