// 两种状态存法各算一次：
//   A. global      —— 模块级全局槽：省事，只有一份 remaining/paused，多实例互相串；
//   B. perInstance —— 按实例存、id 键控、销毁回调删键、lastTickAt 活跃度清扫（本模块做法）。
// 同一组工作量跑两边，记正确性、隔离性、键数量、回收效果、耗时与重放稳定性。
// 时钟全部显式传入（确定性），不依赖真实 setInterval。
// 运行：node timer/bench/compare-state.mjs  -> 写 comparison-results.json
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  createTimerRegistry,
  replayTimerOperations,
  sameReplayTrace,
  staleThreshold,
  STALE_TICK_MULTIPLIER,
  STATE_STRATEGIES,
  pickStateStrategy,
} from '../src/timer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const TICK_INTERVAL_MS = 1000;
export const STALE_FACTOR = STALE_TICK_MULTIPLIER; // 20
export const STALE_LIMIT_MS = staleThreshold(TICK_INTERVAL_MS, STALE_FACTOR); // 20000

// ---------------------------------------------------------------------------
// 做法 A：模块级变量。整个进程只有一个共享槽，所有计时器读写同一份状态。
// 这里用一个闭包对象模拟“挂在模块顶层的 let remaining / let paused”。
// 关键缺陷照真实 bug 形状保留：create 时 paused 缺省回落到共享槽里的旧值，
// 且 start 直接改写唯一的 remaining —— 第二个计时器覆盖第一个。
// ---------------------------------------------------------------------------
export function createGlobalSlot() {
  const moduleState = { remaining: 0, paused: false, lastTickAt: 0, duration: 0 };
  return {
    // 对应 buggy 写法：remaining 是模块级变量，谁创建谁覆盖；
    // paused 没显式传就沿用模块里上一次留下的标记。
    create({ duration = 0, paused } = {}, at = 0) {
      moduleState.duration = duration;
      moduleState.remaining = Math.max(0, duration);
      if (paused !== undefined) moduleState.paused = paused;
      // paused === undefined 时故意不重置：共享标记跨用例残留（探针故障的根因）
      moduleState.lastTickAt = at;
      return this.snapshot();
    },
    tick({ elapsed = 0, at } = {}) {
      moduleState.lastTickAt = at ?? moduleState.lastTickAt;
      if (moduleState.paused) return this.snapshot();
      moduleState.remaining = Math.max(0, moduleState.remaining - elapsed);
      return this.snapshot();
    },
    pause() { moduleState.paused = true; return this.snapshot(); },
    resume() { moduleState.paused = false; return this.snapshot(); },
    snapshot() { return { ...moduleState }; },
  };
}

// 两个零时长探针在“同一个进程、顺序执行”下的表现（复现测试一起跑的条件）。
// 全局槽的 paused 是模块级变量：创建时不显式传 paused 就沿用槽里的旧标记，
// 于是“零时长立即完成”这个用例会读到上一个暂停用例留下的 paused=true。
function probePairGlobal() {
  // 顺序一：立即完成在前（新鲜槽，paused 初值 false）——单独跑必过。
  const fresh = createGlobalSlot();
  const first = fresh.create({ duration: 0 }, 0);
  const firstOk = first.remaining === 0 && first.paused === false;

  // 同一个模块级槽上接着跑“零时长且已暂停”，显式带 paused——它本身也过。
  const second = fresh.create({ duration: 0, paused: true }, 0);
  const pausedOk = second.paused === true && second.remaining === 0;

  // 关键：再开一个“零时长立即完成”（等价于两个用例共用模块状态、顺序不确定时的污染）。
  // create 没传 paused，共享槽里的暂停标记没被重置；tick 因 paused 直接返回、不结算。
  const contaminated = fresh.create({ duration: 0 }, 1);
  const beat = fresh.tick({ elapsed: 0, at: 2 });
  const immediateCaseBlocked = beat.paused === true; // 被残留暂停标记挡住，无法立即完成

  // 反向顺序同样复现：暂停用例先跑留下标记，紧随的立即完成用例挂掉。
  const reversed = createGlobalSlot();
  reversed.create({ duration: 0, paused: true }, 0);
  const afterLeak = reversed.create({ duration: 0 }, 1);
  const reversedLeak = afterLeak.paused === true;

  return {
    firstImmediate: first,
    firstOk,
    pausedCase: second,
    pausedOk,
    contaminated,
    beatAfterContaminated: beat,
    immediateCaseBlocked,
    reversedLeak,
    // 两个用例各自单独跑都过；在同一共享槽上一起跑，污染必然出现。
    togetherPass: firstOk && pausedOk && !immediateCaseBlocked && !reversedLeak,
  };
}

// 并发双计时器覆盖演示：A、B 两个计时器共用一个全局槽。
function concurrentOverwriteGlobal() {
  const slot = createGlobalSlot();
  slot.create({ duration: 1000 }, 0); // A 创建：槽里是 A
  const aView = slot.snapshot();
  slot.create({ duration: 2000 }, 0); // B 创建：A 的剩余被覆盖
  const bView = slot.snapshot();
  slot.tick({ elapsed: 200, at: 200 }); // 一次跳动扣的是“当前槽”（B 的基准）
  const sharedAfterTick = slot.snapshot();
  // A 自己的正确剩余应是 800；全局槽给出的是 1800（2000-200）——界面上两个数字一起跳。
  return {
    aCreationRemaining: aView.remaining,
    bCreationRemaining: bView.remaining,
    sharedAfterTickRemaining: sharedAfterTick.remaining,
    aExpectedAfter200: 800,
    crossTalk: sharedAfterTick.remaining !== 800,
    overwrittenBy: "B",
  };
}

// ---------------------------------------------------------------------------
// 做法 B：按实例存。两个探针用同一个注册表顺序创建，状态各自挂在 id 键上。
// ---------------------------------------------------------------------------
function probePairInstance() {
  const registry = createTimerRegistry({ now: () => 0, interval: TICK_INTERVAL_MS });
  const zero = registry.create({ id: "zero-immediate", duration: 0, at: 0 });
  const paused = registry.create({ id: "zero-paused", duration: 0, paused: true, at: 0 });
  const zeroSnap = zero.snapshot();
  const pausedSnap = paused.snapshot();
  // 两个用例顺序跑、甚至交叉 tick，互不读取对方标记。
  registry.tick("zero-immediate", 1);
  registry.tick("zero-paused", 1);
  const afterInterleave = {
    zero: registry.get("zero-immediate").snapshot(),
    paused: registry.get("zero-paused").snapshot(),
  };
  return {
    zero: zeroSnap,
    paused: pausedSnap,
    afterInterleave,
    pass:
      zeroSnap.remaining === 0 && zeroSnap.done === true && zeroSnap.paused === false &&
      pausedSnap.remaining === 0 && pausedSnap.done === false && pausedSnap.paused === true &&
      afterInterleave.zero.done === true &&
      afterInterleave.paused.paused === true && afterInterleave.paused.remaining === 0,
    registrySize: registry.size(),
  };
}

// 十个计时器并存：独立剩余时间 + 活跃度清扫（阈值 20 个间隔）。
function tenTimersAndSweep() {
  const registry = createTimerRegistry({ now: () => 0, interval: TICK_INTERVAL_MS });
  const N = 10;
  const timers = [];
  for (let i = 0; i < N; i += 1) {
    timers.push(registry.create({ id: `t${i}`, duration: 60000 + i * 1000, at: 0 }));
  }
  // 前 5 个跳动周期，每个计时器在 1000..5000 各跳一次，每次扣 1000。
  for (let round = 1; round <= 5; round += 1) {
    registry.tickAll(round * TICK_INTERVAL_MS);
  }
  const isolated = timers.map((t, i) => {
    const expected = 60000 + i * 1000 - 5 * TICK_INTERVAL_MS;
    return { id: t.id, remaining: t.remaining, expected, ok: t.remaining === expected };
  });
  const isolationOk = isolated.every((x) => x.ok);

  // 之后 8 个被遗弃（不再跳动，也没走 destroy 回调）；留 t0/t1 继续跳。
  const resumeAt = 26 * TICK_INTERVAL_MS; // 距最后一跳 5000 已 21000 > 20000
  registry.tick("t0", resumeAt);
  registry.tick("t1", resumeAt);
  const sweepResult = registry.sweep(resumeAt + 1); // 8 个闲置年龄 21001，超阈值
  const survivors = registry.ids().sort();

  // 显式销毁回调回收：销毁 t0，键立即消失。
  const destroyed = registry.destroy("t0");
  const afterDestroy = registry.size();

  return {
    n: N,
    isolationOk,
    isolated,
    thresholdMs: STALE_LIMIT_MS,
    sweepResult,
    survivorsAfterSweep: survivors,
    destroyResult: destroyed,
    sizeAfterDestroy: afterDestroy,
    gcOk:
      sweepResult.removedCount === 8 &&
      survivors.length === 2 && survivors.includes("t0") && survivors.includes("t1") &&
      afterDestroy === 1 && registry.has("t1"),
  };
}

// 规模/内存代理：建 N 个不销毁，比较两种做法维护的状态槽数量，再清扫。
function scaleAndGrowth() {
  const N = 2000;
  const registry = createTimerRegistry({ now: () => 0, interval: TICK_INTERVAL_MS });
  for (let i = 0; i < N; i += 1) registry.create({ id: `scale-${i}`, duration: 100000, at: 0 });
  const instanceKeysAfterCreate = registry.size();
  const globalKeys = 1; // 全局槽永远一个

  // 全部最后跳动停在 0；推进到阈值之外，一次 sweep 回收全部。
  const sweep = registry.sweep(STALE_LIMIT_MS + 1);
  return {
    n: N,
    globalStateKeys: globalKeys,
    instanceStateKeysAfterCreate: instanceKeysAfterCreate,
    keysRatio: instanceKeysAfterCreate / globalKeys,
    sweepRemoved: sweep.removedCount,
    instanceKeysAfterSweep: registry.size(),
    reclaimedAll: sweep.removedCount === N && registry.size() === 0,
  };
}

// 耗时对照：10 个计时器 × 1000 跳。
function timingComparison() {
  const ROUNDS = 1000;
  const N = 10;

  const gSlot = createGlobalSlot();
  gSlot.create({ duration: 100000 }, 0);
  const gStart = performance.now();
  for (let i = 1; i <= ROUNDS * N; i += 1) gSlot.tick({ elapsed: TICK_INTERVAL_MS, at: i * TICK_INTERVAL_MS });
  const globalMs = performance.now() - gStart;

  const registry = createTimerRegistry({ now: () => 0, interval: TICK_INTERVAL_MS });
  for (let i = 0; i < N; i += 1) registry.create({ id: `bench-${i}`, duration: 1e9, at: 0 });
  const iStart = performance.now();
  for (let round = 1; round <= ROUNDS; round += 1) {
    registry.tickAll(round * TICK_INTERVAL_MS);
  }
  const instanceMs = performance.now() - iStart;

  return {
    timers: N,
    rounds: ROUNDS,
    ticks: N * ROUNDS,
    globalMs: Number(globalMs.toFixed(3)),
    perInstanceMs: Number(instanceMs.toFixed(3)),
    note: "耗时只反映本进程操作开销；全局做法省的是键维护，代价是隔离性为 0。",
  };
}

// 重放 + 服务端对账：同一串操作两次，剩余轨迹一致；去掉对账则后台缺口后结果不同。
function replayAndReconcile() {
  const ops = [
    { op: "create", id: "clock", duration: 60000, interval: TICK_INTERVAL_MS, at: 0 },
    { op: "tick", id: "clock", at: 1000 },
    { op: "tick", id: "clock", at: 2000 },
    { op: "pause", id: "clock", at: 3000 },
    { op: "resume", id: "clock", at: 4000 },
    // 应用进后台 30s：本地跳动停了；恢复时带服务端开始时刻 -56000（相对 at=34000 的基准域）
    { op: "tick", id: "clock", at: 34000 },
    { op: "reconcile", id: "clock", serverStartedAt: -26000, at: 34000 },
  ];
  const a = replayTimerOperations(ops);
  const b = replayTimerOperations(ops);
  const traceStable = sameReplayTrace(a, b);

  // 反例：同一串操作但没有 reconcile —— 后台 30s 没有任何 tick，本地剩余停在 58000。
  const localOnly = replayTimerOperations(ops.filter((op) => op.op !== "reconcile"));
  const withReconcileFinal = a.finalStates.find((s) => s.id === "clock").snapshot;
  const localFinal = localOnly.finalStates.find((s) => s.id === "clock").snapshot;
  const serverAuthoritativeRemaining = Math.max(0, 60000 - (34000 - (-26000))); // 0（已超时）
  return {
    traceStable,
    withReconcile: { remaining: withReconcileFinal.remaining, done: withReconcileFinal.done },
    localOnly: { remaining: localFinal.remaining, done: localFinal.done },
    serverAuthoritativeRemaining,
    reconcileWipesDrift: withReconcileFinal.remaining === serverAuthoritativeRemaining &&
      localFinal.remaining !== serverAuthoritativeRemaining,
    trace: a.remainingTrace.map((s) => `${s.at}:${s.remaining}${s.done ? "D" : s.paused ? "P" : ""}`),
  };
}

export function runComparison() {
  const probeInstance = probePairInstance();
  const probeGlobal = probePairGlobal();
  const overwrite = concurrentOverwriteGlobal();
  const ten = tenTimersAndSweep();
  const scale = scaleAndGrowth();
  const timing = timingComparison();
  const replay = replayAndReconcile();

  const ok =
    probeInstance.pass &&
    probeGlobal.togetherPass === false && // 全局做法在探针同跑条件下确实会串（这是对照要证明的）
    overwrite.crossTalk === true &&
    ten.gcOk &&
    scale.reclaimedAll &&
    replay.traceStable &&
    replay.reconcileWipesDrift;

  return {
    kind: "timer-state-storage-comparison",
    intervalMs: TICK_INTERVAL_MS,
    staleMultiplier: STALE_FACTOR,
    staleThresholdMs: STALE_LIMIT_MS,
    strategies: STATE_STRATEGIES,
    chosenForTenInstances: pickStateStrategy(10),
    chosenForSingleInstance: pickStateStrategy(1),
    probePair: {
      instance: { pass: probeInstance.pass, zero: probeInstance.zero, paused: probeInstance.paused },
      global: {
        togetherPass: probeGlobal.togetherPass,
        immediateCaseBlockedByStickyPause: probeGlobal.immediateCaseBlocked,
        reversedOrderLeak: probeGlobal.reversedLeak,
      },
    },
    globalCrossTalk: overwrite,
    tenTimers: {
      isolationOk: ten.isolationOk,
      gcOk: ten.gcOk,
      sweepRemoved: ten.sweepResult.removedCount,
      survivorsAfterSweep: ten.survivorsAfterSweep,
      sizeAfterDestroy: ten.sizeAfterDestroy,
    },
    scale,
    timing,
    replay,
    ok,
  };
}

export function main() {
  const result = runComparison();
  const out = join(HERE, "comparison-results.json");
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({
    ok: result.ok,
    thresholdMs: result.staleThresholdMs,
    probeInstancePass: result.probePair.instance.pass,
    globalProbeTogetherPass: result.probePair.global.togetherPass,
    globalCrossTalk: result.globalCrossTalk.crossTalk,
    tenGcOk: result.tenTimers.gcOk,
    scaleReclaimedAll: result.scale.reclaimedAll,
    replayStable: result.replay.traceStable,
    reconcileWipesDrift: result.replay.reconcileWipesDrift,
    timing: result.timing,
    written: out,
  }, null, 2));
  if (!result.ok) process.exitCode = 1;
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
