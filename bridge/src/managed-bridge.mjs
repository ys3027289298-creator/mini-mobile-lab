
// 托管桥：在基础 Promise 桥之上补齐四件事——
// 1) 每方法超时（p99 整定，长耗时方法单列）
// 2) 失效表：超时后回调标记失效，原生晚到结果直接丢弃
// 3) 优先级队列 + 等待提权，低频方法不被饿死
// 4) 并发上限：原生侧单线程，超量并发排队反而触发超时
//
// 全部时间由外部时钟注入（clock()），不碰真实定时器，
// 因此同一串事件重放两次，超时点、清理点、内存曲线完全一致。

// 两种失效处理：
// - eager：超时那一刻立即从表里删除，内存干净，每次超时多一趟 O(队列) 扫描
// - lazy：超时只置 dead 标记，记录留到下次调用时顺带扫描清理；
//         省 CPU，但低频场景下失效记录会一直挂着
export function createManagedBridge({
  clock = () => 0,
  defaultTimeoutMs,
  timeouts = new Map(),
  concurrencyCap = 1,
  // 分车道配额：method -> laneName；laneCaps: laneName -> 在途上限。
  // 不传 laneOf 时所有方法共用 concurrencyCap 这一个全局闸门
  laneOf = null,
  laneCaps = new Map(),
  priorities = new Map(), // method -> 基础优先级，数值越大越优先
  agingMs = 500,          // 每等待这么久提一级
  cleanup = 'lazy',       // 'lazy' | 'eager'
  deadTtlFactor = 2,      // lazy 下失效记录最长保留 (deadTtlFactor-1)*timeout
} = {}) {
  if (defaultTimeoutMs === undefined) throw new Error('defaultTimeoutMs required');
  const queued = [];     // 等待调度的调用
  const inflight = new Map(); // id -> entry，已发给原生
  const dead = new Map();     // 失效表：id -> { method, expiredAt, timeoutMs }
  const timedOut = new Map(); // id -> method，两种策略统一记录，供重放核对误判
  const inflightByLane = new Map(); // laneName -> 在途计数
  let memPeak = 0;
  let sender = null; // 调用方注入的原生投递函数，pump 放行时复用
  const stats = {
    submitted: 0,
    dispatched: 0,
    resolved: 0,
    rejected: 0,
    timeouts: 0,
    droppedLate: 0,   // 超时后原生才返回，被丢弃的次数
    unknownLate: 0,   // 收到完全不认识的 id
    swept: 0,         // 失效表清理条数
    falseTimeouts: 0, // 重放时回填：其实原生有返回、只是晚了
  };

  const timeoutFor = (method) => timeouts.get(method) ?? defaultTimeoutMs;
  // 内存口径：在途 + 队列 + 失效表；eager 的失效表恒为 0
  const memNow = () => inflight.size + queued.length + dead.size;
  const sampleMem = () => { memPeak = Math.max(memPeak, memNow()); };

  // 超时统一入口：eager 立即删，lazy 进失效表等 TTL 或原生返回
  function expire(id, method, timeoutMs) {
    timedOut.set(id, method);
    stats.timeouts++;
    if (cleanup === 'eager') {
      stats.swept++;
    } else {
      dead.set(id, { method, expiredAt: clock(), timeoutMs });
    }
  }

  function releaseLane(entry) {
    if (!laneOf || entry.lane === undefined) return;
    const n = (inflightByLane.get(entry.lane) ?? 1) - 1;
    if (n <= 0) inflightByLane.delete(entry.lane);
    else inflightByLane.set(entry.lane, n);
  }

  // 提权：有效优先级 = 基础优先级 + 等待时长换得的级数
  const effPriority = (entry) => {
    const base = priorities.get(entry.method) ?? 0;
    return base + Math.floor((clock() - entry.at) / agingMs);
  };

  // 选队首：有效优先级高者先出，同级别按到达先后（id）保证确定性
  function pickHead() {
    let headIdx = 0;
    for (let i = 1; i < queued.length; i++) {
      const a = queued[i], b = queued[headIdx];
      const pa = effPriority(a), pb = effPriority(b);
      if (pa > pb || (pa === pb && a.id < b.id)) headIdx = i;
    }
    return headIdx;
  }

  // 调度闸门：全局在途未满且该调用所属车道也未满，才放给原生
  function pump() {
    while (queued.length && inflight.size < concurrencyCap) {
      const idx = pickDispatchable();
      if (idx < 0) break;
      dispatch(queued.splice(idx, 1)[0]);
    }
    sampleMem();
  }

  // 选可放行的调用：先按优先级选队首，若它的车道已满则降级找同刻有配额的调用，
  // 找不到就让步，避免一个满配额车道堵死整条队列
  function pickDispatchable() {
    const headIdx = pickHead();
    if (!laneOf) return headIdx;
    const headLane = laneOf(queued[headIdx].method);
    const headCap = laneCaps.get(headLane) ?? concurrencyCap;
    if ((inflightByLane.get(headLane) ?? 0) < headCap) return headIdx;
    return queued.findIndex((e) => {
      const l = laneOf(e.method);
      return (inflightByLane.get(l) ?? 0) < (laneCaps.get(l) ?? concurrencyCap);
    });
  }

  function dispatch(entry) {
    entry.dispatchedAt = clock();
    inflight.set(entry.id, entry);
    if (laneOf) {
      const lane = laneOf(entry.method);
      inflightByLane.set(lane, (inflightByLane.get(lane) ?? 0) + 1);
      entry.lane = lane;
    }
    stats.dispatched++;
    sender({ id: entry.id, method: entry.method, args: entry.args });
  }

  // lazy 清理：下次调用顺带扫一遍，只删过了 TTL 的失效记录
  function sweepDead() {
    if (cleanup !== 'lazy' || dead.size === 0) return;
    const now = clock();
    for (const [id, d] of dead) {
      if (now - d.expiredAt >= d.timeoutMs * (deadTtlFactor - 1)) {
        dead.delete(id);
        stats.swept++;
      }
    }
  }

  return {
    // 发起调用；id 由外部传入（重放时用 trace id，保证与原生回调 id 一致）；
    // send 为原生投递函数。deadline 在入队那一刻定死：排队等待也是用户等待
    call(id, method, args, send) {
      stats.submitted++;
      sender = send;
      if (cleanup === 'lazy') sweepDead();
      const timeoutMs = timeoutFor(method);
      queued.push({ id, method, args, at: clock(), timeoutMs, deadline: clock() + timeoutMs });
      pump();
      return id;
    },

    // 时钟前推：队列里和在途的调用，越过各自 deadline 一律判超时并标记失效
    tick() {
      const now = clock();
      // 先清队列里等死的：并发闸门没放行且 deadline 已过，不必再派给原生
      for (let i = queued.length - 1; i >= 0; i--) {
        const entry = queued[i];
        if (now >= entry.deadline) {
          queued.splice(i, 1);
          expire(entry.id, entry.method, entry.timeoutMs);
        }
      }
      // 再查在途：先复制 key，超时处理会改 Map
      for (const id of [...inflight.keys()]) {
        const entry = inflight.get(id);
        if (now >= entry.deadline) {
          releaseLane(entry);
          inflight.delete(id);
          expire(id, entry.method, entry.timeoutMs);
        }
      }
      // 有在途释放出并发名额，队列继续放行
      pump();
      sampleMem();
    },

    // 原生成功返回
    resolve(id, payload) {
      if (inflight.has(id)) {
        const entry = inflight.get(id);
        releaseLane(entry);
        inflight.delete(id);
        stats.resolved++;
        pump();
        sampleMem();
        return { ok: true, id, method: entry.method, payload };
      }
      if (dead.has(id)) {
        // 失效后晚到：结果直接丢
        stats.droppedLate++;
        return { ok: false, reason: 'expired', id };
      }
      stats.unknownLate++;
      return { ok: false, reason: 'unknown', id };
    },

    // 原生失败返回（同样受失效表约束）
    reject(id, err) {
      if (inflight.has(id)) {
        const entry = inflight.get(id);
        releaseLane(entry);
        inflight.delete(id);
        stats.rejected++;
        pump();
        sampleMem();
        return { ok: true, id, method: entry.method, err };
      }
      if (dead.has(id)) {
        stats.droppedLate++;
        return { ok: false, reason: 'expired', id };
      }
      stats.unknownLate++;
      return { ok: false, reason: 'unknown', id };
    },

    // 重放结束后回收失效表：区分「真不回调」与「误判（其实晚到了）」
    finish(completedIds) {
      for (const id of timedOut.keys()) {
        if (completedIds.has(id)) stats.falseTimeouts++;
      }
      if (cleanup === 'lazy') {
        stats.swept += dead.size;
        dead.clear();
      }
      sampleMem();
      return this.snapshot();
    },

    snapshot() {
      return {
        queued: queued.length,
        inflight: inflight.size,
        dead: dead.size,
        memNow: memNow(),
        memPeak,
        timedOutIds: [...timedOut.keys()],
        timedOutMethods: Object.fromEntries(timedOut),
      };
    },
    // 最近一个超时点（队列内与在途合并取最小）；没有挂起调用时返回 Infinity。
    // 重放器靠它把超时作为虚拟事件插入时间线，而不是等外部事件顺带结算。
    nextDeadline() {
      let d = Infinity;
      for (const e of queued) d = Math.min(d, e.deadline);
      for (const e of inflight.values()) d = Math.min(d, e.deadline);
      return d;
    },
    get stats() { return { ...stats }; },
    get memPeak() { return memPeak; },
  };
}
