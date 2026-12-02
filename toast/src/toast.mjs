
// 轻提示：显示即起定时器、单条展示、有限队列、文案去重、错误打断。
//
// 核心不变式：一条提示的存活时间 = 从它「被显示的那一刻」起算的展示时长，
// 与任何请求回调（成功 / 超时 / 失败）无关。定时器必须在 show 的那一刻启动，
// 不能放在「请求成功」回调里——弱网下请求超时、回调不执行时，否则提示会
// 永远留在屏幕上（线上反馈的卡死问题）。

export const TOAST_DURATION_MS = 3000; // 三个结论之一：单条展示时长 3s
export const MAX_ACCEPTABLE_WAIT_MS = 9000; // 队尾可接受的最大等待 9s
// 三个结论之二：队列长度 = 可接受最大等待 ÷ 单条展示时长 = 9000 / 3000 = 3
export const TOAST_MAX_QUEUE = Math.floor(MAX_ACCEPTABLE_WAIT_MS / TOAST_DURATION_MS);

const INTERRUPT_KINDS = new Set(['error', 'critical']);

// 队列长度由「可接受的最大等待时长 ÷ 单条展示时长」定出。
// 队尾那条最坏要等：当前正在展示的 1 条 + 队列里排在它前面的 Q-1 条，
// 合计 Q 个展示时长，因此 Q = floor(W_max / D)。
export function queueCapacityFor({
  duration = TOAST_DURATION_MS,
  maxAcceptableWaitMs = MAX_ACCEPTABLE_WAIT_MS,
} = {}) {
  if (!Number.isFinite(duration) || duration <= 0) throw new RangeError('duration 必须是正数');
  if (!Number.isFinite(maxAcceptableWaitMs) || maxAcceptableWaitMs < 0) {
    throw new RangeError('maxAcceptableWaitMs 必须是非负数');
  }
  return Math.max(0, Math.floor(maxAcceptableWaitMs / duration));
}

// 优先级：错误 / 严重提示要打断当前提示、立即显示；普通提示排队。
export function shouldInterrupt(kind) {
  return INTERRUPT_KINDS.has(kind);
}

// 安全区偏移：提示不能压到刘海和底部横条
export function offsetFor({ top = 0, bottom = 0, place = 'top' } = {}) {
  return place === 'top' ? { y: top } : { y: -bottom };
}

// 确定性虚拟时钟 + 虚拟定时器：测试与操作重放用它驱动「显示即起」的定时器，
// 不依赖真实墙钟，同一串操作重放多少次，提示条数与事件轨迹都完全一致。
export function createVirtualEnv(start = 0) {
  let nowMs = start;
  const jobs = []; // { id, at, fn }，按触发时间排序
  let nextId = 1;
  return {
    now: () => nowMs,
    get pendingTimers() {
      return jobs.length;
    },
    scheduler: {
      setTimeout(fn, ms) {
        const id = nextId++;
        jobs.push({ id, at: nowMs + Math.max(0, Number(ms) || 0), fn });
        jobs.sort((a, b) => (a.at - b.at) || (a.id - b.id));
        return id;
      },
      clearTimeout(id) {
        const i = jobs.findIndex((job) => job.id === id);
        if (i >= 0) jobs.splice(i, 1);
      },
    },
    // 推进虚拟时间 ms，并触发所有到期定时器。
    // 离散事件语义：触发某个定时器时把时钟拨到它的触发时刻，回调里再排的
    // 下一条定时器（队列晋升）才能拿到正确的出生时间；回调全部跑完后时钟
    // 落到本次 tick 的目标时刻。
    tick(ms) {
      const target = nowMs + Math.max(0, Number(ms) || 0);
      while (jobs.length && jobs[0].at <= target) {
        const job = jobs.shift();
        nowMs = job.at;
        job.fn();
      }
      nowMs = target;
    },
    runDue() {
      while (jobs.length && jobs[0].at <= nowMs) {
        const job = jobs.shift();
        nowMs = job.at;
        job.fn();
      }
    },
  };
}

// createToast：单例式提示管理器（一个管理器对应屏幕上的一个提示槽）。
// options:
//   duration          单条展示时长 ms，默认 3000；从显示那一刻起算
//   maxQueue          排队上限（不含正在展示的 1 条），默认 3
//   now               时钟注入，默认 Date.now
//   scheduler         { setTimeout, clearTimeout } 定时器注入，默认全局定时器
//   overflow          队列满策略：'reject'（丢弃新提示，默认）| 'replace-oldest'（替换最旧排队项）
//   onEvent           事件回调，便于埋点 / 测试观察
export function createToast({
  duration = TOAST_DURATION_MS,
  maxQueue = TOAST_MAX_QUEUE,
  now = () => Date.now(),
  scheduler = null,
  overflow = 'reject',
  onEvent = null,
} = {}) {
  if (!Number.isFinite(duration) || duration <= 0) throw new RangeError('duration 必须是正数');
  if (!Number.isInteger(maxQueue) || maxQueue < 0) throw new RangeError('maxQueue 必须是非负整数');
  if (overflow !== 'reject' && overflow !== 'replace-oldest') {
    throw new RangeError("overflow 只支持 'reject' 或 'replace-oldest'");
  }

  const timers = scheduler ?? {
    setTimeout(fn, ms) {
      const handle = globalThis.setTimeout(fn, ms);
      // 短进程 / 测试里不要让尚未触发的提示定时器拖住退出；浏览器句柄没有 unref。
      if (handle && typeof handle.unref === 'function') handle.unref();
      return handle;
    },
    clearTimeout(handle) {
      if (handle != null) globalThis.clearTimeout(handle);
    },
  };

  const queue = [];
  const log = [];
  let current = null;
  let timerHandle = null;
  let generation = 0; // 换槽 / 清除时递增，让旧定时器回调自动失效
  let seq = 0;

  function emit(type, detail = {}) {
    const event = { type, at: now(), ...detail };
    log.push(event);
    if (typeof onEvent === 'function') onEvent(event);
    return event;
  }

  function clearTimer() {
    if (timerHandle != null) timers.clearTimeout(timerHandle);
    timerHandle = null;
    generation += 1;
  }

  // 关键：在提示显示的那一刻启动关闭定时器，存活时间恒等于 duration。
  // 不接收任何请求对象 / 回调，请求成败与提示生命周期完全解耦。
  function arm(item) {
    clearTimer();
    const gen = generation; // clearTimer 已递增，捕获当前代
    item.at = now();
    timerHandle = timers.setTimeout(() => {
      if (gen !== generation) return; // 已被打断 / 切换 / 清空
      tick();
    }, duration);
  }

  function present(item, meta = {}) {
    current = item;
    arm(item); // 显示即计时
    emit('show', { id: item.id, msg: item.msg, kind: item.kind, at: item.at, ...meta });
  }

  function advance() {
    const done = current;
    clearTimer();
    emit('dismiss', { msg: done.msg, kind: done.kind, id: done.id, reason: 'timeout' });
    const next = queue.shift() ?? null;
    current = next;
    if (current) {
      present(current, { fromQueue: true });
    } else {
      emit('idle');
    }
    return { advanced: true, current };
  }

  // 时钟驱动的到期检查（也兼容外部手动 tick / 注入时钟的自检）。
  function tick() {
    if (!current) return { advanced: false, current: null };
    if (now() - current.at < duration) return { advanced: false, current };
    return advance();
  }

  function normalize(input, extra) {
    let msg;
    let kind = 'info';
    let extraOptions = {};
    if (typeof input === 'string') {
      msg = input;
      if (typeof extra === 'string') kind = extra;
      else if (extra && typeof extra === 'object') ({ kind = 'info', ...extraOptions } = extra);
    } else if (input && typeof input === 'object') {
      ({ msg, kind = 'info', ...extraOptions } = input);
      if (typeof extra === 'string') kind = extra;
      else if (extra && typeof extra === 'object') extraOptions = { ...extraOptions, ...extra };
    } else {
      throw new TypeError('show 的文案必须是字符串，或 { msg, kind } 对象');
    }
    return { msg: String(msg ?? ''), kind: String(kind || 'info'), extraOptions };
  }

  function show(input, extra) {
    const { msg, kind } = normalize(input, extra);
    const interrupting = shouldInterrupt(kind);

    // 第一道闸：相同文案去重，连点 / 重放不会刷屏。
    const dupCurrent = current && current.msg === msg ? current : null;
    const dupQueueIndex = queue.findIndex((q) => q.msg === msg);

    if (!interrupting) {
      // 普通提示：同名（无论在展示还是排队）一律去重，保持既有契约。
      if (dupCurrent || dupQueueIndex >= 0) return { ok: false, reason: 'duplicate' };
    } else {
      // 错误 / 严重级：
      //  - 同名错误已经在屏幕上 → 重复，不重新计时；
      //  - 同名项还在队列里 → 删掉排队副本，让错误直接上屏；
      //  - 同名普通提示正在展示 → 继续走打断分支，完成优先级升级。
      if (dupCurrent && shouldInterrupt(dupCurrent.kind)) return { ok: false, reason: 'duplicate' };
      if (dupQueueIndex >= 0) {
        const [old] = queue.splice(dupQueueIndex, 1);
        emit('replace-queued', { msg, removedKind: old.kind });
      }
    }

    const item = { id: (seq += 1), msg, kind, at: now() };

    // 槽位空闲：直接显示，定时器此刻启动。
    if (!current) {
      present(item, { shown: true });
      return { ok: true, shown: true, id: item.id };
    }

    // 错误类：打断当前提示立即显示。不排队、不受 maxQueue 限制，
    // 否则用户连点五次出错要等五轮才能看到最后一个错误。
    if (interrupting) {
      const replaced = current;
      emit('interrupt', {
        msg: replaced.msg,
        kind: replaced.kind,
        id: replaced.id,
        by: msg,
        byKind: kind,
      });
      // 被打断的当前提示已经完成曝光，直接让出槽位，不回队
      // （避免过期的成功提示在错误之后又冒出来）；队列中等待的提示保留。
      emit('dismiss', { msg: replaced.msg, kind: replaced.kind, id: replaced.id, reason: 'interrupted' });
      present(item, { shown: true, interrupted: true, replaced: replaced.msg });
      return { ok: true, shown: true, interrupted: true, id: item.id, replaced: replaced.msg };
    }

    // 普通提示：同一时刻只显示一条，其余进入长度有限的队列。
    if (queue.length >= maxQueue) {
      if (overflow === 'replace-oldest') {
        const dropped = queue.shift();
        queue.push(item);
        emit('overflow', { policy: 'replace-oldest', dropped: dropped.msg, msg });
        return { ok: true, shown: false, queued: queue.length, replaced: dropped.msg };
      }
      emit('overflow', { policy: 'reject', reason: 'queue_full', msg });
      return { ok: false, reason: 'queue_full' };
    }

    queue.push(item);
    emit('enqueue', { id: item.id, msg, kind, queueLength: queue.length });
    return { ok: true, shown: false, queued: queue.length };
  }

  // 手动关闭当前提示并切换到下一条（例如点击提示 / 页面卸载）。
  function dismiss() {
    if (!current) return { advanced: false, current: null };
    return advance();
  }

  // 清空队列并关闭当前提示（登出 / 离开页面时使用）。
  function clear() {
    clearTimer();
    const closed = current?.msg ?? null;
    queue.length = 0;
    if (current) emit('dismiss', { msg: current.msg, kind: current.kind, reason: 'cleared' });
    current = null;
    emit('idle', { cleared: true });
    return { cleared: true, closed };
  }

  return {
    show,
    tick,
    dismiss,
    clear,
    // 兼容既有自检的读取方式
    get current() {
      return current;
    },
    get pending() {
      return queue.length;
    },
    // 新增的可观察接口
    get queue() {
      return queue.map(({ id, msg, kind, at }) => ({ id, msg, kind, at }));
    },
    get events() {
      return log.map((event) => ({ ...event }));
    },
    get duration() {
      return duration;
    },
    get maxQueue() {
      return maxQueue;
    },
  };
}
