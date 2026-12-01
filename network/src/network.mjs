
// 弱网：离线队列（按业务语义定有效期、依赖重放、去重）+ 网络状态判定（迟滞、可复现的切换计数）

// ---------------- 有效期 ----------------

// 有效期按请求类别给上限，不统一成一个数：
// - 读：上限是数据可接受的陈旧度，过期重放会返回过时数据；
// - 写：上限是「重放时仍算同一个业务动作」的时间窗，过期重放可能重复下单；
// - 0：不可撤销的副作用，不入队，让用户显式重试。
// 调用方可以用 ttlMs / expiresAt 收紧，但不能超过类别上限。
export const TTL_CLASSES = Object.freeze({
  'inventory.query': 30_000,    // 库存秒级变化，30s 内重放的读数还有意义
  'catalog.query': 600_000,     // 商品列表 10min
  'profile.query': 86_400_000,  // 个人资料 24h
  'order.create': 120_000,      // 下单 2min：再晚重放已经是另一笔生意
  'order.pay': 60_000,          // 支付 1min
  'order.cancel': 600_000,      // 撤单 10min
  'share.post': 0,              // 分享等不可撤销副作用，不重放
});

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function createTtlPolicy({ classes = TTL_CLASSES, fallbackMs = 0 } = {}) {
  const table = { ...classes };
  const policy = {
    classes: table,
    // 类别上限；没有 kind 的旧请求视为无上限；未知类别默认 0（拒绝重放）。
    ceilingFor(kind) {
      if (kind == null) return Infinity;
      return hasOwn(table, kind) ? table[kind] : fallbackMs;
    },
    // 规则：effective = min(类别上限, 请求自报 ttlMs)。0 表示不可重放。
    ttlFor(req = {}) {
      const ceiling = policy.ceilingFor(req.kind);
      const asked = req.ttlMs == null ? Infinity : req.ttlMs;
      if (!(ceiling > 0) || !(asked > 0)) return 0;
      return Math.min(ceiling, asked);
    },
  };
  return policy;
}

// ---------------- 离线队列 ----------------

export function createOfflineQueue({
  now = () => Date.now(),
  max = 100,
  ttlPolicy = createTtlPolicy(),
  maxDeps = 16,
  allowForwardDeps = true,
  retainKeys = null,
} = {}) {
  const items = [];
  const doneIds = new Set();
  const doneKeys = new Set();
  const deadKeys = new Set();
  const keyCap = Math.max(16, retainKeys ?? max * 4);
  let nextId = 0;
  let online = true;

  function remember(set, value) {
    set.add(value);
    while (set.size > keyCap) set.delete(set.values().next().value);
  }

  // 剔除过期项，并把依赖已死的请求一并剔除：
  // 否则依赖方会带着一个永远不会再发生的前提重放（例如没建单就支付）。
  // 被剔除的项只有当它「已满足」才算 blocked；它自己也会过期时不算。
  function removeExpired(at = now()) {
    const dead = new Set();
    for (const it of items) if (at >= it.expiresAt) dead.add(it.id);

    // 级联：依赖的请求过期/被剔除后，依赖方也活不了
    let grew = true;
    while (grew) {
      grew = false;
      const deadKeysNow = new Set();
      for (const it of items) if (dead.has(it.id) && it.key !== undefined) deadKeysNow.add(it.key);
      for (const it of items) {
        if (dead.has(it.id)) continue;
        if (it.dependsOn.some((id) => dead.has(id))) { dead.add(it.id); grew = true; }
        else if (it.waiting.some((key) => deadKeysNow.has(key))) { dead.add(it.id); grew = true; }
      }
    }

    let expired = 0;
    let blocked = 0;
    for (const it of items) {
      if (!dead.has(it.id)) continue;
      if (at >= it.expiresAt) { expired++; continue; }
      // 自己没过期，却没机会发了：前提还没完成就过期
      const depGone = it.dependsOn.some((id) => dead.has(id));
      const waitGone = it.waiting.length > 0;
      if (depGone || waitGone) blocked++;
      else expired++; // 理论上不可达；保底不吞计数
    }
    for (let i = items.length - 1; i >= 0; i--) {
      if (!dead.has(items[i].id)) continue;
      const it = items[i];
      if (it.key !== undefined) {
        doneKeys.delete(it.key);
        remember(deadKeys, it.key);
      }
      items.splice(i, 1);
    }
    return { expired, blocked };
  }

  function push(req = {}) {
    removeExpired();
    if (items.length >= max) return { ok: false, reason: 'full' };
    if (req.key !== undefined) {
      if (items.some((i) => i.key === req.key)) return { ok: false, reason: 'duplicate' };
      if (doneKeys.has(req.key)) return { ok: false, reason: 'duplicate' };
    }

    const ttl = ttlPolicy.ttlFor(req);
    // Infinity（未分类旧请求）按无上限处理；0 或负数一律拒绝入队。
    if (!(ttl > 0)) return { ok: false, reason: 'not_replayable' };
    const at = now();
    let expiresAt = ttl === Infinity ? Infinity : at + ttl;
    // 调用方给了绝对有效期时取更早的那个
    if (req.expiresAt != null) expiresAt = Math.min(expiresAt, req.expiresAt);
    if (expiresAt <= at) return { ok: false, reason: 'expired' };

    const refs = req.dependsOn == null
      ? []
      : Array.isArray(req.dependsOn) ? req.dependsOn : [req.dependsOn];
    if (refs.length > maxDeps) return { ok: false, reason: 'too_many_dependencies' };

    // 依赖表达：队列内已存在的请求存 id；尚未入队的 key 先记下，入队时再连边。
    // 每条请求记住它依赖谁，这就是依赖的内存成本（每条边一个 id / 一个 key）。
    const dependsOn = [];
    const waiting = [];
    for (const ref of refs) {
      if (typeof ref === 'number') {
        if (items.some((i) => i.id === ref)) { dependsOn.push(ref); continue; }
        if (doneIds.has(ref)) continue;
        return { ok: false, reason: 'unknown_dependency', dependency: ref };
      }
      if (typeof ref === 'string') {
        const hit = items.find((i) => i.key === ref);
        if (hit) { dependsOn.push(hit.id); continue; }
        if (doneKeys.has(ref)) continue;
        if (deadKeys.has(ref)) return { ok: false, reason: 'dependency_expired', dependency: ref };
        if (!allowForwardDeps) return { ok: false, reason: 'unknown_dependency', dependency: ref };
        waiting.push(ref);
        continue;
      }
      return { ok: false, reason: 'invalid_dependency', dependency: ref };
    }

    const item = {
      ...req,
      id: ++nextId,
      at,
      expiresAt,
      dependsOn, // 队列内依赖的 id
      waiting,   // 尚未出现的前向依赖 key
    };

    // 新请求可能正是别的请求在等的前向依赖：连边并解锁
    if (req.key !== undefined) {
      for (const it of items) {
        if (!it.waiting.length) continue;
        if (it.waiting.includes(req.key)) {
          it.waiting = it.waiting.filter((k) => k !== req.key);
          it.dependsOn.push(item.id);
        }
      }
    }
    items.push(item);
    return { ok: true, id: item.id, size: items.length, expiresAt: item.expiresAt };
  }

  const ready = (it) => it.dependsOn.length === 0 && it.waiting.length === 0;

  async function flush(send) {
    if (!online) return { sent: 0, left: items.length };
    const first = removeExpired();
    let expired = first.expired;
    let blocked = first.blocked;
    let sent = 0;
    let failed = false;
    let stalled = false;

    while (items.length) {
      // await 期间时间在走，每次发送前重新剔除过期项
      if (items.some((i) => now() >= i.expiresAt)) {
        const r = removeExpired();
        expired += r.expired;
        blocked += r.blocked;
        continue;
      }
      // 依赖都已满足的请求才能发：依赖方不会越过它等的前提
      const next = items.find(ready);
      if (!next) { stalled = true; break; }
      try {
        await send(next);
      } catch {
        failed = true; // 失败留在队里，下轮重试；依赖它的请求自然也不会被发
        break;
      }
      items.splice(items.indexOf(next), 1);
      sent++;
      remember(doneIds, next.id);
      if (next.key !== undefined) remember(doneKeys, next.key);
      // 前提已满足，清掉依赖方对它的引用，内存随重放回落
      for (const it of items) {
        if (it.dependsOn.length) it.dependsOn = it.dependsOn.filter((id) => id !== next.id);
        if (next.key !== undefined && it.waiting.length) {
          it.waiting = it.waiting.filter((k) => k !== next.key);
        }
      }
    }

    return { sent, left: items.length, expired, blocked, failed, stalled };
  }

  return {
    setOnline(v) { online = Boolean(v); return online; },
    get online() { return online; },
    push,
    flush,
    size() { return items.length; },
    peek() { return items[0] ?? null; },
    // 依赖表达的内存成本：每条请求 + 每条依赖边（id 或前向 key）各占一项
    stats() {
      const dependencyEdges = items.reduce(
        (n, it) => n + it.dependsOn.length + it.waiting.length,
        0,
      );
      const retainedKeys = doneKeys.size + deadKeys.size;
      return {
        size: items.length,
        dependencyEdges,
        retainedKeys,
        approxBytes: items.length * 64 + dependencyEdges * 8 + retainedKeys * 8,
      };
    },
  };
}

// ---------------- 状态判定 ----------------

// 反应窗口 = 阈值 × 单次探测间隔。误判率与真实断网时长的关系就写成这两个窗口：
// - 断网持续 < 判离线窗口：不切换（把短抖动当抖动，而不是断网）；
// - 断网持续 >= 判离线窗口：切换一次；
// - 恢复持续 >= 恢复窗口：再切换一次。
export function detectionWindow(threshold, probeMs) {
  return threshold * probeMs;
}

function assertThreshold(name, value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be an integer >= 1`);
  }
}

export function createNetState({
  failThreshold = 3,
  okThreshold = 2,
  probeMs = 3000,
  initial = 'online',
} = {}) {
  assertThreshold('failThreshold', failThreshold);
  assertThreshold('okThreshold', okThreshold);
  if (!(probeMs > 0)) throw new Error('probeMs must be > 0');

  let fails = 0;
  let oks = 0;
  let state = initial === 'offline' ? 'offline' : 'online';
  let transitions = 0;

  return {
    // 连续失败到 failThreshold 判离线；连续成功到 okThreshold 判恢复。
    // 中途反向结果会清零对应方向的计数（迟滞：两个阈值不必相等）。
    report(ok) {
      const prev = state;
      if (ok) { fails = 0; oks++; } else { oks = 0; fails++; }
      if (!ok && fails >= failThreshold) state = 'offline';
      else if (ok && oks >= okThreshold) state = 'online';
      if (state !== prev) transitions++;
      return state;
    },
    get state() { return state; },
    get transitions() { return transitions; },
    get counters() { return { fails, oks }; },
    // 判离线/恢复的窗口，用来和真实断网时长对比
    get reactionMs() { return detectionWindow(failThreshold, probeMs); },
    get recoveryMs() { return detectionWindow(okThreshold, probeMs); },
  };
}

// 同一抖动序列跑两次得到同一组状态与切换次数（无随机、无时钟依赖）。
export function simulateNetState(sequence, options = {}) {
  const net = createNetState(options);
  const states = [];
  for (const ok of sequence) states.push(net.report(Boolean(ok)));
  return { state: net.state, transitions: net.transitions, states };
}

// 按「阈值 × 探测间隔」的规则从 run 长度直接预测切换次数：
// 一段连续失败只有在状态在线且长度 >= failThreshold 时才切到离线；
// 一段连续成功只有在状态离线且长度 >= okThreshold 时才切回在线。
export function predictSwitches(sequence, options = {}) {
  const { failThreshold = 3, okThreshold = 2, initial = 'online' } = options;
  assertThreshold('failThreshold', failThreshold);
  assertThreshold('okThreshold', okThreshold);
  let state = initial === 'offline' ? 'offline' : 'online';
  let switches = 0;
  let i = 0;
  while (i < sequence.length) {
    const ok = Boolean(sequence[i]);
    let j = i + 1;
    while (j < sequence.length && Boolean(sequence[j]) === ok) j++;
    const len = j - i;
    if (!ok && state === 'online' && len >= failThreshold) { state = 'offline'; switches++; }
    else if (ok && state === 'offline' && len >= okThreshold) { state = 'online'; switches++; }
    i = j;
  }
  return switches;
}

// 把「断网 burstMs + 在线 goodMs」的一个抖动周期折算成 probe 序列。
export function periodicProbes({ burstMs, goodMs, probeMs = 3000 } = {}) {
  if (!(probeMs > 0)) throw new Error('probeMs must be > 0');
  const bad = Math.max(0, Math.floor(burstMs / probeMs));
  const good = Math.max(0, Math.floor(goodMs / probeMs));
  return { bad, good };
}

// 周期抖动下的切换次数估计：直接跑周期的 probe 序列，首周期与后续周期分开算，
// 因为首周期从在线起步，状态是接续的。
export function estimateSwitches({
  burstMs,
  goodMs,
  failThreshold = 3,
  okThreshold = 2,
  probeMs = 3000,
  cycles = 1,
} = {}) {
  const { bad, good } = periodicProbes({ burstMs, goodMs, probeMs });
  const cycleMs = (bad + good) * probeMs;
  const period = [...Array(bad).fill(false), ...Array(good).fill(true)];
  const opts = { failThreshold, okThreshold };

  // 用 predictSwitches 跑整个序列，避免手写递推
  const traceOf = (n) => {
    const out = [];
    for (let c = 0; c < n; c++) out.push(...period);
    return out;
  };
  const total = predictSwitches(traceOf(cycles), opts);
  const firstCycle = predictSwitches(traceOf(1), opts);
  const perCycle = (total - firstCycle) / Math.max(1, cycles - 1);

  return {
    cycleMs,
    windowMs: detectionWindow(failThreshold, probeMs),
    recoverMs: detectionWindow(okThreshold, probeMs),
    trips: bad >= failThreshold,
    probes: { bad, good },
    firstCycle,
    perCycle,
    total,
    perMinute: cycleMs > 0 ? (perCycle * 60000) / cycleMs : 0,
  };
}
