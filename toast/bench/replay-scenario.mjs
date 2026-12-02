// 固定操作串 + 确定性重放：
//   node 里跑 `runCanonicalReplay()` 两次，得到的提示条数与事件轨迹必须一致。
// 场景覆盖反馈里的全部要点：
//   1. 弱网请求超时与提示生命周期解耦（定时器在显示那一刻已启动）；
//   2. 连续操作不再叠屏：同一时刻只有一条，其余进有限队列；
//   3. 相同文案去重；
//   4. 队列满（= 可接受最大等待 / 展示时长）后的拒绝策略；
//   5. 错误提示打断当前提示立即上屏，同类重复错误去重，不同错误连续打断。
//
// 时间单位 ms，全部走 createVirtualEnv 的虚拟时钟，不依赖墙钟与随机数。

import { createToast, createVirtualEnv, TOAST_DURATION_MS, TOAST_MAX_QUEUE } from '../src/toast.mjs';

// 同一串操作脚本：at 是相对场景起点的毫秒偏移。
// request 仅用于刻画弱网背景；管理器不接收请求，请求成败不影响提示。
export const CANONICAL_SCRIPT = [
  { at: 0, msg: '资料已保存', kind: 'info', request: { outcome: 'timeout', timeoutAt: 12000 } },
  { at: 300, msg: '列表已刷新', kind: 'info' },
  { at: 600, msg: '草稿已同步', kind: 'info' },
  { at: 900, msg: '图片上传完成', kind: 'info' },
  { at: 1200, msg: '备注已更新', kind: 'info' }, // 队列已有 3 条 → queue_full
  { at: 1500, msg: '资料已保存', kind: 'info' }, // 与在屏提示同名 → duplicate
  { at: 1800, msg: '网络超时，请重试', kind: 'error', request: { outcome: 'timeout', timeoutAt: 3000 } },
  { at: 2100, msg: '网络超时，请重试', kind: 'error' }, // 同名错误在屏 → duplicate
  { at: 2400, msg: '提交失败：字段为空', kind: 'error' }, // 不同错误 → 打断当前错误
  { at: 2600, msg: '稍后自动重试', kind: 'info' }, // 队列仍满 → queue_full
];

// 排水时长：远超最后一条提示的展示窗口，保证所有定时器都已触发。
export const DRAIN_HORIZON_MS = 20000;

// 期望的确定性结果（脚本固定，结论可被测试与验证脚本直接核对）。
export const EXPECTED = Object.freeze({
  displayedCount: 6, // 3 次即时上屏（首条 + 2 次错误打断）+ 3 次队列晋升
  immediateShows: 3,
  queuedAccepted: 3,
  duplicates: 2,
  queueFullRejects: 2,
  interrupts: 2,
  stuckAfterDrain: 0,
  order: [
    '资料已保存', // t=0 显示
    '网络超时，请重试', // t=1800 打断
    '提交失败：字段为空', // t=2400 打断
    '列表已刷新', // t=5400 队列晋升
    '草稿已同步', // t=8400
    '图片上传完成', // t=11400
  ],
});

export function runCanonicalReplay({
  duration = TOAST_DURATION_MS,
  maxQueue = TOAST_MAX_QUEUE,
  script = CANONICAL_SCRIPT,
  drainHorizonMs = DRAIN_HORIZON_MS,
} = {}) {
  const env = createVirtualEnv(0);
  const manager = createToast({ duration, maxQueue, now: env.now, scheduler: env.scheduler });

  const opTrace = [];
  const tally = { shown: 0, queued: 0, duplicate: 0, queueFull: 0, interrupted: 0 };

  for (const op of script) {
    env.tick(op.at - env.now()); // 推进到操作时刻，期间到期的定时器正常触发
    const result = manager.show(op.msg, op.kind);
    let outcome;
    if (result.reason === 'duplicate') {
      outcome = 'duplicate';
      tally.duplicate += 1;
    } else if (result.reason === 'queue_full') {
      outcome = 'queue_full';
      tally.queueFull += 1;
    } else if (result.interrupted) {
      outcome = 'interrupt-shown';
      tally.interrupted += 1;
      tally.shown += 1;
    } else if (result.shown) {
      outcome = 'shown';
      tally.shown += 1;
    } else {
      outcome = `queued:${result.queued}`;
      tally.queued += 1;
    }
    opTrace.push({ at: env.now(), msg: op.msg, kind: op.kind, outcome });
  }

  // 推进到排水终点，让全部展示时长走完。
  env.tick(Math.max(0, drainHorizonMs - env.now()));

  // manager.events 已是浅拷贝的纯数据事件，保留全部字段（by/replaced 等）供轨迹比对。
  const events = manager.events.map((event) => ({ ...event }));

  const displayOrder = events.filter((e) => e.type === 'show').map((e) => e.msg);
  const displayedCount = events.filter((e) => e.type === 'show').length;
  const stuck = manager.current ? 1 : 0;

  return {
    duration,
    maxQueue,
    opTrace,
    tally,
    events,
    displayOrder,
    displayedCount,
    stuck,
    finalCurrent: manager.current?.msg ?? null,
    pending: manager.pending,
    pendingTimers: env.pendingTimers,
  };
}

// 跑两次并比对：同一串操作必须给出同样的提示条数与完整轨迹。
export function replayTwice(options) {
  const a = runCanonicalReplay(options);
  const b = runCanonicalReplay(options);
  const strip = (r) => JSON.stringify({
    opTrace: r.opTrace,
    tally: r.tally,
    events: r.events,
    displayOrder: r.displayOrder,
    displayedCount: r.displayedCount,
    stuck: r.stuck,
    finalCurrent: r.finalCurrent,
    pending: r.pending,
  });
  return {
    runs: [a, b],
    displayedCounts: [a.displayedCount, b.displayedCount],
    identicalTrace: strip(a) === strip(b),
  };
}
