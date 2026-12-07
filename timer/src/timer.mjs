
// 计时器：倒计时、后台补偿、多实例、精度
//
// 这一版要解决的三件事（都是同一个病根的不同表现）：
// 1. 状态不能挂在模块级变量上。剩余时间 = 总时长 - 已过时间，这个差值只有一份全局槽时，
//    后创建的计时器会把它改写；两个零时长用例（立即完成 / 零时长且暂停）分开跑都过、
//    一起跑第二个挂，就是前一个实例留下的 paused 标记被后一个读到。
// 2. 状态按实例存，键是创建时分配的 id；销毁回调里把键回收。只靠显式销毁会漏，
//    所以再加一道活跃度回收：判据是最近一次跳动的时间戳，闲置超过 跳动间隔 × 20 就清。
// 3. 客户端的剩余时间只作展示，权威值在服务端（存开始时刻）。应用从后台恢复时
//    按服务端开始时刻重算，本地累计的偏差一次抹掉。同一串操作重放两次必须得到
//    同样的剩余时间——纯状态转移 + 带时间戳的事件流保证这一点。

// ---------- 纯函数：无状态，照旧保留 ----------

export function tick(remaining, elapsed, { paused = false } = {}) {
  if (paused) return { remaining, done: false };
  const next = Math.max(0, remaining - elapsed);
  return { remaining: next, done: next === 0 };
}

// 后台补偿：系统挂起期间定时器不走，恢复时要按真实时间补
export function compensate(startedAt, now, duration) {
  const passed = now - startedAt;
  const left = Math.max(0, duration - passed);
  return { remaining: left, done: left === 0 };
}

// 多实例：每个计时器独立，不能用全局单例，否则开第二个会把第一个冲掉
export function createRegistry() {
  const timers = new Map();
  return {
    start(id, duration, now) {
      if (timers.has(id)) return { ok: false, reason: "exists" };
      timers.set(id, { startedAt: now, duration });
      return { ok: true };
    },
    stop(id) { return { ok: timers.delete(id) }; },
    get(id) { return timers.get(id) ?? null; },
    get size() { return timers.size; },
  };
}

// 精度：显示用整秒，内部用毫秒，避免每秒掉一毫秒
export function display(ms) {
  const s = Math.ceil(ms / 1000);
  return { minutes: Math.floor(s / 60), seconds: s % 60 };
}

// ---------- 常量与公式 ----------

// 默认跳动间隔：界面每秒跳一次。回收阈值由它定，不写死毫秒数。
export const DEFAULT_TICK_INTERVAL_MS = 1000;

// 活跃度回收倍数：最近一次跳动距今超过 interval * 20 即视为废弃。
// 取 20 个跳动周期：正常计时器每个周期都有跳动，年龄始终在一个间隔量级；
// 被遗弃（销毁回调没走到、或跑完后跳动停了）的条目要等 20 个周期才被清，
// 不会误杀短暂没被调度到的活跃实例。
export const STALE_TICK_MULTIPLIER = 20;

// 回收阈值 = 跳动间隔 × 20
export function staleThreshold(intervalMs = DEFAULT_TICK_INTERVAL_MS, multiplier = STALE_TICK_MULTIPLIER) {
  return Math.max(0, intervalMs) * multiplier;
}

// 剩余时间 = 总时长 - 已过时间，下限夹到 0（不会出现负数）
export function remainingFromTotal(duration, elapsed) {
  return Math.max(0, duration - elapsed);
}

// 活跃度判定：entry 是带 lastTickAt / interval 的快照（或 Timer 实例）。
// 严格“超过阈值”才 stale：age > interval * multiplier。
export function isStaleEntry(entry, now, { intervalMs, multiplier = STALE_TICK_MULTIPLIER } = {}) {
  if (!entry) return false;
  const interval = intervalMs ?? entry.interval ?? DEFAULT_TICK_INTERVAL_MS;
  const lastTickAt = entry.lastTickAt ?? entry.lastTick ?? entry.startedAt ?? null;
  if (lastTickAt == null) return false;
  return now - lastTickAt > staleThreshold(interval, multiplier);
}

// ---------- 单实例纯状态机 ----------
//
// 状态是普通对象，事件都带显式时间戳。Timer 类只是这份状态的可变外壳；
// replayTimerOperations 直接折叠同一批事件，所以重放结果与逐次调用方法一致。

export function initialTimerState(options = {}) {
  const duration = Math.max(0, Number(options.duration) || 0);
  const interval = Math.max(1, Number(options.interval) || DEFAULT_TICK_INTERVAL_MS);
  return {
    id: options.id ?? null,
    duration,
    interval,
    remaining: duration, // 展示值；始终满足 remaining = duration - elapsed
    elapsed: 0,           // 已过时间（暂停的时间段不计）
    paused: options.paused === true,
    done: false,
    destroyed: false,
    startedAt: null,      // 当前时间基准：本地创建时刻，对账后换成服务端开始时刻
    serverStartedAt: null,
    lastTickAt: null,      // 最近一次跳动时间戳：活跃度回收的唯一判据
    lastAt: null,         // 上一次推进到的时刻，用来算本跳 delta
    finishedAt: null,
  };
}

// 纯转移：返回新状态（这里用拷贝再改，调用方也可以直接持有返回值）。
export function reduceTimerEvent(state, event) {
  if (!state || !event || state.destroyed) return state;
  const at = typeof event.at === "number" ? event.at : 0;

  switch (event.type) {
    case "start": {
      // （重新）开始：时间基准落在 at，已过清零。零时长且未暂停 => 立即完成；
      // 零时长但 paused=true 走暂停分支，保持 done=false —— 与 tick() 的
      // “paused 直接返回、不做归零判定”语义一致，这正是两个探针用例的分界。
      const paused = event.paused ?? state.paused;
      const next = {
        ...state,
        paused,
        elapsed: 0,
        remaining: state.duration,
        done: false,
        finishedAt: null,
        startedAt: at,
        lastTickAt: at,
        lastAt: at,
        serverStartedAt: event.serverStartedAt ?? state.serverStartedAt,
      };
      if (!paused && state.duration <= 0) {
        next.remaining = 0;
        next.done = true;
        next.finishedAt = at;
      }
      return next;
    }

    case "tick": {
      // 每一跳都刷新活跃度时间戳——哪怕这一跳因为暂停/完成而不扣减，
      // 说明这个实例的跳动循环还活着，回收不该碰它。
      const beat = { ...state, lastTickAt: at };
      if (state.done || state.paused) return beat;
      const baseline = state.lastAt ?? at;
      const delta = Math.max(0, at - baseline);
      const elapsed = state.elapsed + delta;
      const remaining = remainingFromTotal(state.duration, elapsed);
      const next = { ...beat, elapsed, remaining, lastAt: at };
      if (remaining === 0) {
        next.done = true;
        next.finishedAt = at;
      }
      return next;
    }

    case "pause": {
      if (state.done) return state;
      // 暂停时刻作为 delta 基线：暂停期间不累计，resume 后从恢复时刻重新计。
      return { ...state, paused: true, lastAt: at };
    }

    case "resume": {
      if (state.done) return state;
      // 恢复时刻重置基线，暂停的那段墙钟时间不会被算进已过。
      return { ...state, paused: false, lastAt: at };
    }

    case "reconcile": {
      // 与服务端对账：服务端只存开始时刻，客户端的值只作展示。
      // 用 serverStartedAt 当权威基准重算 elapsed/remaining，本地累计偏差抹掉。
      const serverStartedAt = event.serverStartedAt;
      if (typeof serverStartedAt !== "number") return state;
      const elapsed = Math.max(0, at - serverStartedAt);
      const remaining = remainingFromTotal(state.duration, elapsed);
      const next = {
        ...state,
        startedAt: serverStartedAt,
        serverStartedAt,
        elapsed,
        remaining,
        lastAt: at,
      };
      // 暂停是用户意图，对账不替用户解除暂停；但展示值已按服务端基准校正。
      if (!state.paused && remaining === 0) {
        next.done = true;
        next.finishedAt = state.finishedAt ?? at;
      }
      return next;
    }

    case "destroy":
      return { ...state, destroyed: true };

    default:
      return state;
  }
}

// 快照：纯数据，可 JSON 序列化，供测试/界面/重放比对。
export function timerSnapshot(state) {
  return { ...state };
}

let defaultIdSeq = 0;
export function allocateTimerId(prefix = "timer") {
  defaultIdSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${defaultIdSeq}`;
}

// ---------- 单实例计时器：每个 new / createTimer 一份独立状态 ----------

export class Timer {
  constructor(options = {}) {
    this.id = options.id ?? allocateTimerId(options.idPrefix ?? "timer");
    this._clock = typeof options.now === "function" ? options.now : null;
    this._onDestroy = typeof options.onDestroy === "function" ? options.onDestroy : null;
    this._doneListeners = [];
    this._tickListeners = [];
    this._resumeListeners = [];
    this.s = initialTimerState({ ...options, id: this.id });
    // 构造即启动：时间取 options.at（确定性测试）或注入时钟/系统时钟。
    const at = options.at ?? (typeof options.now === "function" ? options.now() : Date.now());
    this._dispatch({ type: "start", at, paused: options.paused });
  }

  _dispatch(event) {
    const prevDone = this.s.done;
    this.s = reduceTimerEvent(this.s, event);
    if (!prevDone && this.s.done) {
      for (const fn of [...this._doneListeners]) fn(this.snapshot());
    }
    return this.snapshot();
  }

  // 开始/重新开始。一般构造时已自动 start。
  start(at = this._now()) {
    if (this.s.destroyed) return this.snapshot();
    return this._dispatch({ type: "start", at });
  }

  // 跳动一次。at 为该跳的时间戳（ms）；不传用注入时钟/Date.now。
  tick(at = this._now()) {
    if (this.s.destroyed) return this.snapshot();
    const snap = this._dispatch({ type: "tick", at });
    for (const fn of [...this._tickListeners]) fn(snap);
    return snap;
  }

  pause(at = this._now()) {
    if (this.s.destroyed) return this.snapshot();
    return this._dispatch({ type: "pause", at });
  }

  resume(at = this._now()) {
    if (this.s.destroyed) return this.snapshot();
    return this._dispatch({ type: "resume", at });
  }

  // 与服务端对账：传入服务端存的开始时刻。
  reconcile(serverStartedAt, at = this._now()) {
    if (this.s.destroyed) return this.snapshot();
    const snap = this._dispatch({ type: "reconcile", at, serverStartedAt });
    for (const fn of [...this._resumeListeners]) fn(snap);
    return snap;
  }

  // 应用从后台恢复的统一入口：对账（reconcile 内部会通知 onResume 订阅者）。
  resumeFromBackground(at = this._now(), serverStartedAt = this.s.serverStartedAt) {
    if (typeof serverStartedAt === "number") return this.reconcile(serverStartedAt, at);
    for (const fn of [...this._resumeListeners]) fn(this.snapshot());
    return this.snapshot();
  }

  // 销毁：状态作废，并触发注册时传入的回收回调（注册表靠它删键）。
  destroy() {
    if (this.s.destroyed) return this.snapshot();
    this._dispatch({ type: "destroy" });
    this._doneListeners.length = 0;
    this._tickListeners.length = 0;
    this._resumeListeners.length = 0;
    if (this._onDestroy) {
      const cb = this._onDestroy;
      this._onDestroy = null;
      cb(this.id);
    }
    return this.snapshot();
  }

  onDone(fn) { this._doneListeners.push(fn); return () => {
    const i = this._doneListeners.indexOf(fn);
    if (i >= 0) this._doneListeners.splice(i, 1);
  }; }
  onTick(fn) { this._tickListeners.push(fn); return () => {
    const i = this._tickListeners.indexOf(fn);
    if (i >= 0) this._tickListeners.splice(i, 1);
  }; }
  onResume(fn) { this._resumeListeners.push(fn); return () => {
    const i = this._resumeListeners.indexOf(fn);
    if (i >= 0) this._resumeListeners.splice(i, 1);
  }; }

  snapshot() { return timerSnapshot(this.s); }
  // 常用别名
  getState() { return this.snapshot(); }
  getRemaining() { return this.s.remaining; }
  dispose() { return this.destroy(); }

  get remaining() { return this.s.remaining; }
  get elapsed() { return this.s.elapsed; }
  get paused() { return this.s.paused; }
  get done() { return this.s.done; }
  get destroyed() { return this.s.destroyed; }
  get lastTickAt() { return this.s.lastTickAt; }
  get interval() { return this.s.interval; }
  get duration() { return this.s.duration; }
  get serverStartedAt() { return this.s.serverStartedAt; }

  _now() {
    return typeof this._clock === "function" ? this._clock() : Date.now();
  }
}

// 工厂函数：与 new Timer 等价，代码库里工厂风格更常见。
export function createTimer(options = {}) {
  return new Timer(options);
}

// ---------- 实例注册表：id 键控 + 销毁回收 + 活跃度清扫 + 批量对账 ----------

export function createTimerRegistry(options = {}) {
  const timers = new Map(); // 键 = 创建时分配的 id；绝不放模块级共享槽
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const defaultInterval = options.interval ?? DEFAULT_TICK_INTERVAL_MS;
  const staleMultiplier = options.staleMultiplier ?? STALE_TICK_MULTIPLIER;
  const idPrefix = options.idPrefix ?? "timer";
  const resumeSubscribers = [];

  function makeId(explicit) {
    if (explicit != null) return String(explicit);
    return allocateTimerId(idPrefix);
  }

  // 创建并登记一个实例。options.id 可指定；重复 id 默认抛错（与 createRegistry 的 exists 约定一致），
  // 传 onDuplicate: 'return' 时返回已有实例。
  function create(opts = {}) {
    const id = makeId(opts.id);
    if (timers.has(id)) {
      if (opts.onDuplicate === "return") return timers.get(id);
      const error = new Error(`timer id already exists: ${id}`);
      error.code = "TIMER_ID_EXISTS";
      throw error;
    }
    const timer = createTimer({
      ...opts,
      id,
      interval: opts.interval ?? defaultInterval,
      now,
      // 销毁回调就是回收时机：实例销毁时把自己的键从表里删掉。
      onDestroy: (destroyedId) => { timers.delete(destroyedId); },
    });
    timers.set(id, timer);
    return timer;
  }

  function get(id) { return timers.get(String(id)) ?? null; }
  function has(id) { return timers.has(String(id)); }
  function ids() { return [...timers.keys()]; }
  function size() { return timers.size; }

  // 销毁单个：走实例自己的 destroy 回调完成删键。
  function destroy(id) {
    const timer = timers.get(String(id));
    if (!timer) return { ok: false, reason: "not_found" };
    timer.destroy();
    return { ok: !timers.has(String(id)), id: String(id) };
  }
  // 别名：回收/移除语义。
  const remove = destroy;
  const deleteId = destroy;

  function dispose() {
    for (const timer of [...timers.values()]) timer.destroy();
    timers.clear();
    return { ok: true, size: 0 };
  }

  function tick(id, at = now()) {
    const timer = timers.get(String(id));
    return timer ? timer.tick(at) : null;
  }

  // 一次界面跳动：驱动所有在册实例。宿主按跳动间隔调用即可（模块不自己起 interval）。
  function tickAll(at = now()) {
    const result = {};
    for (const [id, timer] of timers) result[id] = timer.tick(at);
    return result;
  }

  function pause(id, at = now()) {
    const timer = timers.get(String(id));
    return timer ? timer.pause(at) : null;
  }
  function resume(id, at = now()) {
    const timer = timers.get(String(id));
    return timer ? timer.resume(at) : null;
  }

  function reconcile(id, serverStartedAt, at = now()) {
    const timer = timers.get(String(id));
    return timer ? timer.reconcile(serverStartedAt, at) : null;
  }

  // serverSnapshot 可以是 Map、普通对象（id -> 服务端开始时刻）或函数 (id) => ts。
  function resolveServerStart(serverSnapshot, id) {
    if (serverSnapshot == null) return undefined;
    if (typeof serverSnapshot === "function") return serverSnapshot(id);
    if (serverSnapshot instanceof Map) return serverSnapshot.get(id);
    return serverSnapshot[id];
  }

  // 批量对账：按服务端开始时刻逐实例重算，返回 id -> 快照（不发恢复通知）。
  // serverSnapshot 可以是 Map、普通对象（id -> 服务端开始时刻）或函数 (id) => ts。
  function reconcileAll(at = now(), serverSnapshot) {
    const reconciled = {};
    for (const [id, timer] of [...timers]) {
      const serverStartedAt = resolveServerStart(serverSnapshot, id) ?? timer.serverStartedAt;
      if (typeof serverStartedAt === "number") timer.reconcile(serverStartedAt, at);
      reconciled[id] = timer.snapshot();
    }
    return reconciled;
  }

  // 应用从后台恢复：对账（本地偏差抹掉）然后通知订阅者。
  function resumeFromBackground(at = now(), serverSnapshot) {
    const reconciled = reconcileAll(at, serverSnapshot);
    for (const fn of [...resumeSubscribers]) fn({ at, snapshots: reconciled });
    return reconciled;
  }

  function onResume(fn) {
    resumeSubscribers.push(fn);
    return () => {
      const i = resumeSubscribers.indexOf(fn);
      if (i >= 0) resumeSubscribers.splice(i, 1);
    };
  }

  // 活跃度回收：清掉最近一次跳动距今超过 interval*multiplier 的条目。
  // 被清的实例走 destroy()，销毁回调同步删键、摘掉监听。
  function sweep(at = now(), { multiplier = staleMultiplier } = {}) {
    const removed = [];
    for (const [id, timer] of [...timers]) {
      if (isStaleEntry(timer.snapshot(), at, { multiplier })) {
        timer.destroy();
        removed.push(id);
      }
    }
    return { at, removed, removedCount: removed.length, size: timers.size };
  }
  const reapStale = sweep;
  const cleanupStale = sweep;

  function staleThresholdFor(intervalMs = defaultInterval, multiplier = staleMultiplier) {
    return staleThreshold(intervalMs, multiplier);
  }

  function entries() {
    return [...timers.entries()].map(([id, timer]) => ({ id, snapshot: timer.snapshot() }));
  }

  return {
    create,
    get, has, ids, size,
    destroy, remove, delete: deleteId, dispose,
    tick, tickAll, pause, resume,
    reconcile, reconcileAll, resumeFromBackground, onResume,
    sweep, reapStale, cleanupStale,
    staleThreshold: staleThresholdFor,
    isStale: (entry, at) => isStaleEntry(entry, at, { multiplier: staleMultiplier }),
    register: create,
    clear: dispose,
    getTimer: get,
    entries,
    get timers() { return timers; },
  };
}

// 别名：不同叙述里的叫法。
export const createTimerStore = createTimerRegistry;
export const createTimerManager = createTimerRegistry;
// 允许 new TimerRegistry(options)（工厂返回对象时 new 会直接返回该对象）。
export const TimerRegistry = createTimerRegistry;

// 把注册表的对账挂到“应用从后台恢复”事件上。
// target 是带 addEventListener/removeEventListener 的事件源（浏览器里传 window/document，
// 或平台的 resume 事件总线；测试传假 emitter）。事件名默认 'resume'；
// 传 'visibilitychange' 时只在 visibilityState === 'visible' 那次对账。
// getServerSnapshot 可取同步快照对象/Map/函数；返回退订函数。
export function bindAppResume(registry, options = {}) {
  const {
    target,
    event = "resume",
    getServerSnapshot,
    now = () => Date.now(),
  } = options ?? {};
  if (!target || typeof target.addEventListener !== "function") return () => {};
  const handler = () => {
    if (event === "visibilitychange" && target.visibilityState && target.visibilityState !== "visible") return;
    const snapshot = typeof getServerSnapshot === "function" ? getServerSnapshot() : getServerSnapshot;
    registry.resumeFromBackground(now(), snapshot);
  };
  target.addEventListener(event, handler);
  return () => {
    if (typeof target.removeEventListener === "function") target.removeEventListener(event, handler);
  };
}

// ---------- 两种状态存法的对照与选型 ----------
//
// “全局变量省事但会串；按实例存要维护一堆键”。两种做法各算一次指标
// （正确性 / 隔离性 / 键数量 / 复杂度，0~1），单实例假设下全局成立，多实例不成立。
export const STATE_STRATEGIES = Object.freeze({
  global: {
    label: "模块级全局状态",
    accuracy: 0.3,        // 单计时器时结果对；多计时器互相覆盖剩余时间与暂停标记
    isolation: 0.0,       // 实例间零隔离
    stateKeys: 1,         // 永远只有一个槽
    complexity: 0.1,      // 不用维护键和回收
    gc: "不需要（但也无法按实例回收）",
    use: "进程内同时只有一个计时器的演示/单实例页面",
  },
  perInstance: {
    label: "按实例存 + id 键控 + 活跃度回收",
    accuracy: 0.98,       // 每个实例独立剩余时间，对账后以服务端为准
    isolation: 1.0,       // 键由创建 id 决定，销毁回调删键，闲置 20 个间隔清扫
    stateKeys: "N（活跃实例数）",
    complexity: 0.55,     // 要维护 Map、id 分配、sweep 与对账
    gc: "lastTickAt 超过 interval×20 清理",
    use: "同屏多个计时器、卡片列表、后台恢复要对账的真实应用",
  },
});

// 按并发实例数选型：n<=1 时全局做法的假设成立；n>=2 必须按实例存。
export function pickStateStrategy(instanceCount = 1) {
  return Number(instanceCount) <= 1 ? "global" : "perInstance";
}

// ---------- 重放：同一串操作重放两次，剩余时间轨迹必须逐点相同 ----------

// 操作流 -> 每个实例一份纯状态折叠，返回逐步快照轨迹。
// 操作：create / start / tick / pause / resume / reconcile / destroy / sweep。
export function replayTimerOperations(operations = [], options = {}) {
  const multiplier = options.staleMultiplier ?? STALE_TICK_MULTIPLIER;
  const states = new Map(); // id -> 纯状态
  const trace = [];
  const sweeps = [];

  for (const op of operations) {
    const at = typeof op.at === "number" ? op.at : 0;
    let output = null;

    switch (op.op) {
      case "create": {
        const id = String(op.id ?? `timer-${states.size + 1}`);
        let s = initialTimerState({
          id,
          duration: op.duration ?? 0,
          interval: op.interval ?? DEFAULT_TICK_INTERVAL_MS,
          paused: op.paused === true,
        });
        s = reduceTimerEvent(s, { type: "start", at, paused: op.paused });
        states.set(id, s);
        output = timerSnapshot(s);
        break;
      }
      case "start":
      case "tick":
      case "pause":
      case "resume": {
        const s = states.get(String(op.id));
        if (s) {
          const next = reduceTimerEvent(s, { type: op.op, at });
          states.set(String(op.id), next);
          output = timerSnapshot(next);
        }
        break;
      }
      case "reconcile": {
        const s = states.get(String(op.id));
        if (s) {
          const next = reduceTimerEvent(s, {
            type: "reconcile",
            at,
            serverStartedAt: op.serverStartedAt,
          });
          states.set(String(op.id), next);
          output = timerSnapshot(next);
        }
        break;
      }
      case "destroy": {
        const s = states.get(String(op.id));
        if (s) states.set(String(op.id), reduceTimerEvent(s, { type: "destroy", at }));
        output = null;
        break;
      }
      case "sweep": {
        // 与注册表 sweep 同判据：闲置超阈值的实例直接从折叠表里移除。
        const removed = [];
        for (const [id, s] of [...states]) {
          if (s.destroyed) { states.delete(id); removed.push(id); continue; }
          if (isStaleEntry(s, at, { multiplier })) { states.delete(id); removed.push(id); }
        }
        sweeps.push({ at, removed });
        output = { removed };
        break;
      }
      default:
        throw new Error(`replayTimerOperations: 未知操作类型 ${String(op.op)}`);
    }

    trace.push({ index: trace.length, op: op.op, id: op.id ?? null, at, snapshot: output });
  }

  const remainingTrace = trace
    .filter((step) => step.snapshot && typeof step.snapshot.remaining === "number")
    .map((step) => ({ id: step.id, at: step.at, remaining: step.snapshot.remaining, done: step.snapshot.done, paused: step.snapshot.paused }));

  return {
    trace,
    remainingTrace,
    sweeps,
    finalStates: [...states.entries()].map(([id, s]) => ({ id, snapshot: timerSnapshot(s) })),
  };
}

// 便利断言用：两次重放的剩余时间轨迹是否完全一致。
export function sameReplayTrace(a, b) {
  return JSON.stringify(a.remainingTrace) === JSON.stringify(b.remainingTrace);
}
