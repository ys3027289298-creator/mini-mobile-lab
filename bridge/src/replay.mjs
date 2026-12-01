
// 确定性重放：模拟「JS 侧托管桥 + 单线程原生侧」的完整时序
// 原生侧按方法画像分车道：普通方法走主单线程，长跑方法（选图等）走独立车道，
// 避免一次选图占用处理机几秒、把后面的普通调用全部队头阻塞到超时。
// trace 只提供每次调用的处理耗时，真正的完成时刻由派发时刻 + 排队 + 处理时长推出
import { createManagedBridge } from './managed-bridge.mjs';

function buildCallEvents(trace) {
  return trace.calls
    .map((c) => ({ at: c.at, id: c.id, method: c.method }))
    .sort((a, b) => a.at - b.at || a.id - b.id);
}

// 单车道 FIFO 处理机：容量内并发处理，超出的在车道队列里等
function createLane(capacity) {
  const queue = [];
  const busy = []; // { id, method, finishAt, lost }
  return {
    submit(job) {
      if (busy.length < capacity) {
        busy.push(job);
      } else {
        queue.push(job);
      }
    },
    // 推进到 clock，返回本刻完成的任务
    advance(clock) {
      const done = [];
      for (let i = busy.length - 1; i >= 0; i--) {
        if (busy[i].finishAt <= clock) {
          done.push(busy.splice(i, 1)[0]);
        }
      }
      while (busy.length < capacity && queue.length) {
        const job = queue.shift();
        job.finishAt = clock + job.durationMs;
        busy.push(job);
      }
      return done;
    },
    nextFinishAt() {
      return busy.length ? Math.min(...busy.map((j) => j.finishAt)) : Infinity;
    },
  };
}

export function replay(trace, config) {
  const calls = buildCallEvents(trace);
  const durationById = new Map(trace.completions.map((c) => [c.id, c.durationMs]));
  const trueCompletedIds = new Set(trace.completions.map((c) => c.id));
  const longRunMethods = new Set(
    Object.entries(trace.profiles).filter(([, p]) => p.longRun).map(([m]) => m),
  );
  // 快车道：基础耗时 15ms 以内的方法独立成道，不被 saveFile 这类百毫秒级调用队头阻塞
  const fastMethods = new Set(
    Object.entries(trace.profiles).filter(([, p]) => !p.longRun && p.baseMs <= 15).map(([m]) => m),
  );

  let t = 0;
  const clock = () => t;
  const bridge = createManagedBridge({ ...config, clock });
  const sent = [];

  // 三条原生车道：容量默认取桥的全局并发上限，或由 config.laneCaps 按车道指定
  const capOf = (name, fallback) => config.laneCaps?.get(name) ?? fallback;
  const fastLane = createLane(capOf('fast', config.concurrencyCap));
  const mainLane = createLane(capOf('main', 2));
  const longLane = createLane(capOf('long', 1));
  const lanes = { fast: fastLane, main: mainLane, long: longLane };
  const laneOf = (method) => {
    if (longRunMethods.has(method)) return longLane;
    if (fastMethods.has(method)) return fastLane;
    return mainLane;
  };

  const enqueueNative = (msg) => {
    sent.push(msg);
    const lost = !trueCompletedIds.has(msg.id);
    const durationMs = durationById.get(msg.id) ?? 0;
    const job = { id: msg.id, method: msg.method, durationMs, finishAt: t + durationMs, lost };
    laneOf(msg.method).submit(job);
  };

  const nextNativeAt = () => Math.min(fastLane.nextFinishAt(), mainLane.nextFinishAt(), longLane.nextFinishAt());
  let i = 0;
  const outcomes = [];
  const pendingCompletions = []; // 车道完成、待按时间交付给桥的回调

  const pumpNative = () => {
    for (const lane of Object.values(lanes)) {
      for (const job of lane.advance(t)) {
        if (!job.lost) pendingCompletions.push({ id: job.id, method: job.method, at: job.finishAt });
      }
    }
    pendingCompletions.sort((a, b) => a.at - b.at || a.id - b.id);
  };
  const deliverDue = () => {
    while (pendingCompletions.length && pendingCompletions[0].at <= t) {
      const c = pendingCompletions.shift();
      const r = bridge.resolve(c.id, { ok: true });
      outcomes.push({ at: c.at, id: c.id, ...r });
    }
  };

  // 主循环：时钟在「下一个 JS 调用 / 下一个原生完成 / 最近超时点」三者间取最早
  while (i < calls.length || nextNativeAt() !== Infinity || bridge.nextDeadline() !== Infinity) {
    const nextCallAt = i < calls.length ? calls[i].at : Infinity;
    const next = Math.min(nextCallAt, nextNativeAt(), bridge.nextDeadline());
    if (!Number.isFinite(next)) break;
    t = next;
    // 顺序确定：原生处理机推进 → 交付本刻回调 → 结算超时 → 发起新调用
    pumpNative();
    deliverDue();
    bridge.tick();
    while (i < calls.length && calls[i].at === t) {
      const ev = calls[i++];
      bridge.call(ev.id, ev.method, {}, enqueueNative);
    }
    pumpNative();
  }

  // 误判 = 桥判了超时、但原生其实完成并尝试回调的调用（晚到被丢也算）；
  // 真不回调（trace 里就没有 completion）的不计入误判
  const finalSnapshot = bridge.finish(trueCompletedIds);
  return {
    stats: bridge.stats,
    snapshot: finalSnapshot,
    memPeak: bridge.memPeak,
    outcomes,
    sent,
  };
}

// 对照两种失效处理：超时即删（eager）与保留到原生返回/TTL 再删（lazy）
// 各跑一次同样的 trace，按内存峰值排序选一个；同时给出 CPU 侧的清理次数差异
export function compareCleanupStrategies(trace, config) {
  const eager = replay(trace, { ...config, cleanup: 'eager' });
  const lazy = replay(trace, { ...config, cleanup: 'lazy' });
  const runs = [
    { strategy: 'eager', memPeak: eager.memPeak, swept: eager.stats.swept, droppedLate: eager.stats.droppedLate, unknownLate: eager.stats.unknownLate },
    { strategy: 'lazy', memPeak: lazy.memPeak, swept: lazy.stats.swept, droppedLate: lazy.stats.droppedLate, unknownLate: lazy.stats.unknownLate },
  ].sort((a, b) => a.memPeak - b.memPeak || a.strategy.localeCompare(b.strategy));
  return {
    runs,
    winner: runs[0].strategy,
    // 两策略的超时集合必须一致：失效处理只影响内存，不影响判定
    sameTimeoutSet: JSON.stringify(eager.snapshot.timedOutIds) === JSON.stringify(lazy.snapshot.timedOutIds),
    eager,
    lazy,
  };
}
