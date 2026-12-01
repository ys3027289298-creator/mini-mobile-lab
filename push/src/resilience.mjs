
// 推送韧性：分级限流、退避重试（只排队尾）、按业务半衰期过期
//
// 大促事故锚点（20:00 营销 500 万条，平时日均 10 万）：
//   - 旧自限 1000 条/秒，是厂商通道 500 条/秒限流悬崖的两倍；
//   - 失败消息被重排队首，被限流的批次反复占用通道 → 正反馈，积压 300 万、到次日早晨才消化；
//   - 营销消息超过 2 小时基本作废，却被硬发了一整夜。
// 本模块给出三个关键数的可执行实现：
//   1) 限流分级阈值：常态 450/s（厂商 500 的九折）→ 收敛 250/s → 熔断 0（半开探测 50/s），
//      交易/安全类另走 100/50/s 保底通道，不被营销风暴饿死；
//   2) 重试最大排队延迟：指数退避 1s 起、上限 60s、全抖动、最多 8 次，重试一律进延迟队列尾部；
//   3) 消息过期时间：TTL = 该类型点击率半衰期（CTR 降到峰值一半的时间），
//      营销 2h、交易 12h（小时级，不按天）、安全 30min、社交 1h、系统 6h。

export const MS = 1;
export const SECOND = 1000 * MS;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

// 业务类型 → 点击率半衰期 H（毫秒）。过期时间口径取 TTL = H。
// 数值来自各类型推送 CTR 的时间衰减观测：营销活动时效约 2 小时；交易回执是小时级而非天级。
export const CTR_HALF_LIFE_MS = Object.freeze({
  marketing: 2 * HOUR, // 营销/活动：题目给定约 2h，超时 CTR 腰斩且内容基本作废
  transactional: 12 * HOUR, // 交易/订单/支付/物流：推荐 12h，可按子类在 6–24h 收紧/放宽
  security: 30 * MINUTE, // 账号安全/风控提醒：分钟级，需即时处理（验证码凭证自身 5–10min）
  chat: 1 * HOUR, // 社交/IM：活跃会话半衰期短，1h 后通知价值快速下降
  system: 6 * HOUR, // 系统/服务通知：版本、维护等，时效最宽
});

// 队列优先级：0 为交易/安全（必须先送、走保底），1 为营销/社交/系统（bulk 尽力而为）
export const CLASS_PRIORITY = Object.freeze({
  transactional: 0,
  security: 0,
  marketing: 1,
  chat: 1,
  system: 1,
});

// 高优先级类别的保底出口速率（条/秒），由独立令牌桶承载，不受营销熔断影响
export const CLASS_RESERVED_RATE = Object.freeze({
  transactional: 100,
  security: 50,
});

// 统一策略表：三个关键数都在这里，调参只改这一处
export const PUSH_POLICY = Object.freeze({
  // 厂商通道硬悬崖：超过该速率厂商返回限流（事故实测 500/s）
  vendorHardCapPerSec: 500,
  // 限流分级阈值（单厂商通道出口，条/秒）
  rateTiers: Object.freeze({
    normal: 450, // L0 常态：500 × 0.9，留 10% 给秒级窗口抖动/多 worker/时钟偏差
    degrade: 250, // L1 收敛：观测到限流信号后乘 0.5 减速
    open: 0, // L2 熔断：营销出口暂停，交易保底通道照常
    halfOpenProbe: 50, // 熔断冷却后半开探测速率
  }),
  limiter: Object.freeze({
    burstToRate: 1, // 突发桶容量 = 当前速率，不允许囤积超过 1 秒的突发
    mildRlRatio: 0.01, // 10s 窗口内限流响应占比 > 1% → L1
    severeFailRatio: 0.2, // 30s 窗口失败占比 ≥ 20% → L2 熔断
    consecutiveFailures: 50, // 或连续 50 次调用全失败 → L2
    mildWindowMs: 10 * SECOND,
    severeWindowMs: 30 * SECOND,
    openMs: 30 * SECOND, // 熔断打开时长
    healthyMs: 30 * SECOND, // 连续健康 30s 才升档恢复
    rampStepPerWindow: 50, // 半开/收敛恢复时每健康窗口 +50/s
  }),
  retry: Object.freeze({
    baseMs: 1 * SECOND, // 首次失败后等待 1s
    maxDelayMs: 60 * SECOND, // ★ 重试的最大排队延迟（单步退避上限）60s
    maxAttempts: 8, // 每条消息最多 8 次投递（含首次），超限进死信
    jitter: 'full', // full jitter：把重试打散，避免百万级同步重试形成第二波
  }),
  backlog: Object.freeze({
    highWater: 1_000_000, // 待发积压高水位：触发上游背压/营销入口降速
    lowWater: 100_000, // 回落到低水位恢复入口
  }),
});

// 按业务类型取过期时间（TTL = 半衰期）。调用方也可在消息上显式带 ttlMs 覆盖（只能按业务收紧）。
export function ttlForType(type, { halfLives = CTR_HALF_LIFE_MS } = {}) {
  const ttl = halfLives[type];
  if (ttl === undefined) {
    throw new Error(`未知消息类型 "${type}"：必须在 CTR_HALF_LIFE_MS 中登记或显式提供 ttlMs`);
  }
  return ttl;
}

// 给消息冻结 expiresAt：入队时定死，之后不随重试延长（重试不得刷新过期时间）
export function withExpiry(msg, { now = () => Date.now(), ttlFor = ttlForType } = {}) {
  const createdAt = msg.createdAt ?? now();
  const ttlMs = msg.ttlMs ?? ttlFor(msg.type);
  return { ...msg, createdAt, expiresAt: msg.expiresAt ?? createdAt + ttlMs };
}

export function isExpired(msg, now = Date.now()) {
  return typeof msg?.expiresAt === 'number' && now >= msg.expiresAt;
}

// 指数退避 + 抖动。attempt 为“已经失败的次数”（0 = 第一次失败后的等待）。
// 返回延迟毫秒数，上界为 maxDelayMs；jitter='none' 用于测试与确定性调度。
export function backoffDelayMs(attempt, {
  baseMs = PUSH_POLICY.retry.baseMs,
  maxDelayMs = PUSH_POLICY.retry.maxDelayMs,
  jitter = PUSH_POLICY.retry.jitter,
  rng = Math.random,
} = {}) {
  const exp = Math.min(maxDelayMs, baseMs * 2 ** Math.max(0, attempt));
  if (jitter === 'none') return exp;
  if (jitter === 'equal') return exp / 2 + rng() * (exp / 2); //  equal jitter：[exp/2, exp]
  return rng() * exp; // full jitter：[0, exp]，风暴下最能打散同步重试
}

// 令牌桶：按真实/虚拟时钟惰性补令牌，tryTake 是发送前的唯一闸门
export function createTokenBucket({ ratePerSec, burst = ratePerSec, now = () => Date.now() } = {}) {
  let rate = ratePerSec;
  let capacity = burst;
  let tokens = burst;
  let last = now();

  function refill(at) {
    const elapsedSec = Math.max(0, (at - last) / 1000);
    if (elapsedSec > 0) {
      tokens = Math.min(capacity, tokens + elapsedSec * rate);
      last = at;
    }
  }

  return {
    // 换档时同时调整突发容量，避免降速瞬间把旧桶里的令牌一次放出去
    setRate(nextRate, nextBurst = nextRate) {
      rate = nextRate;
      capacity = nextBurst;
      tokens = Math.min(tokens, capacity);
    },
    tryTake(n = 1, at = now()) {
      refill(at);
      if (tokens >= n) {
        tokens -= n;
        return true;
      }
      return false;
    },
    available(at = now()) {
      refill(at);
      return tokens;
    },
    get rate() {
      return rate;
    },
  };
}

// 分级限流器：把厂商 500/s 悬崖、限流信号和熔断状态做成闭环控制。
// 用法（worker/仿真器每个调度周期）：
//   const limiter = createTieredRateLimiter({ now });
//   if (limiter.tryTake(1, t)) { 发送... }
//   limiter.report({ total, rateLimited, failed, at: t }); // 回灌本周期结果
export function createTieredRateLimiter({ policy = PUSH_POLICY, now = () => Date.now() } = {}) {
  const P = policy.limiter;
  const R = policy.rateTiers;
  const bucket = createTokenBucket({ ratePerSec: R.normal, burst: R.normal * P.burstToRate, now });

  // normal(L0,450) → 观测轻度限流 → degrade(L1,250)
  // 任意非 open 态出现严重失败 → open(L2,0) → 冷却 openMs → half_open(50)
  // half_open 再失败 → 回 open；连续健康 healthyMs → degrade(250) → 再健康 → normal(450)
  let state = 'normal';
  let openedAt = 0;
  let halfOpenSince = 0;
  let degradeSince = 0;
  let allFailStreak = 0;
  const log = []; // 每个观测周期一条 { at, total, rl, fail }

  function prune(at) {
    while (log.length > 0 && at - log[0].at > P.severeWindowMs) log.shift();
  }

  function windowSums(at, windowMs) {
    let total = 0;
    let rl = 0;
    let fail = 0;
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const e = log[i];
      if (at - e.at > windowMs) break;
      total += e.total;
      rl += e.rl;
      fail += e.fail;
    }
    return { total, rl, fail };
  }

  function windowHasFailure(at, windowMs) {
    return log.some((e) => e.at > at - windowMs && (e.fail > 0 || e.rl > 0));
  }

  function applyRate(r) {
    bucket.setRate(r, r * P.burstToRate);
  }

  function report(sample = {}) {
    const at = sample.at ?? now();
    const e = {
      at,
      total: sample.total ?? 0,
      rl: sample.rateLimited ?? 0,
      fail: sample.failed ?? 0,
    };
    log.push(e);
    prune(at);

    // 连续“整批全失败”计数（单条偶发失败不触发熔断）
    if (e.total > 0 && e.fail >= e.total) allFailStreak += e.total;
    else allFailStreak = 0;

    if (state === 'open') {
      if (at - openedAt >= P.openMs) {
        state = 'half_open';
        halfOpenSince = at;
        applyRate(R.halfOpenProbe);
      }
      return snapshot();
    }

    if (state === 'half_open') {
      if (e.fail > 0 || e.rl > 0) {
        state = 'open';
        openedAt = at;
        applyRate(R.open);
        return snapshot();
      }
      if (at - halfOpenSince >= P.healthyMs && !windowHasFailure(at, P.healthyMs)) {
        state = 'degrade';
        degradeSince = at;
        applyRate(R.degrade);
      }
      return snapshot();
    }

    const mild = windowSums(at, P.mildWindowMs);
    const severe = windowSums(at, P.severeWindowMs);
    const mildRlRatio = mild.total > 0 ? mild.rl / mild.total : 0;
    const severeFailRatio = severe.total > 0 ? severe.fail / severe.total : 0;

    if (severeFailRatio >= P.severeFailRatio || allFailStreak >= P.consecutiveFailures) {
      state = 'open';
      openedAt = at;
      applyRate(R.open);
      return snapshot();
    }

    if (mildRlRatio > P.mildRlRatio) {
      if (state !== 'degrade') {
        state = 'degrade';
        degradeSince = at;
        applyRate(R.degrade);
      }
      return snapshot();
    }

    if (state === 'degrade') {
      if (at - degradeSince >= P.healthyMs && !windowHasFailure(at, P.healthyMs)) {
        state = 'normal';
        applyRate(R.normal);
      }
    }

    return snapshot();
  }

  function snapshot() {
    return { state, rate: bucket.rate, allFailStreak };
  }

  return {
    report,
    tryTake: (n = 1, at = now()) => bucket.tryTake(n, at),
    available: (at = now()) => bucket.available(at),
    state: () => state,
    rate: () => bucket.rate,
    snapshot,
  };
}

// 最小二叉堆：按可见时间排序，用于延迟重试队列（到期才允许回到队尾）
function heapPush(heap, node) {
  heap.push(node);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heap[p].at < heap[i].at || (heap[p].at === heap[i].at && heap[p].seq <= heap[i].seq)) break;
    [heap[p], heap[i]] = [heap[i], heap[p]];
    i = p;
  }
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let smallest = i;
      if (l < heap.length && (heap[l].at < heap[smallest].at || (heap[l].at === heap[smallest].at && heap[l].seq < heap[smallest].seq))) smallest = l;
      if (r < heap.length && (heap[r].at < heap[smallest].at || (heap[r].at === heap[smallest].at && heap[r].seq < heap[smallest].seq))) smallest = r;
      if (smallest === i) break;
      [heap[i], heap[smallest]] = [heap[smallest], heap[i]];
      i = smallest;
    }
  }
  return top;
}

// 韧性推送队列：
//   - 两条优先级 FIFO 就绪车道（交易/安全优先于营销 bulk）；
//   - 失败消息带退避延迟进入延迟堆，到期后追加到就绪车道【队尾】，绝不重排队首；
//   - 出队/清扫时按 expiresAt 丢弃过期消息；
//   - 超过 maxAttempts 进死信队列并计数告警。
// 队列本身不调用厂商、不做限流；worker 用 createTieredRateLimiter 的令牌驱动 pop/ack/nack。
export function createResilientPushQueue({ policy = PUSH_POLICY, now = () => Date.now(), rng = Math.random } = {}) {
  const lanes = [[], []]; // lanes[0] = priority 0（交易/安全），lanes[1] = priority 1（bulk）
  const inflight = new Map(); // id -> entry（已 pop 待 ack/nack）
  const delayed = new Map(); // id -> entry（退避等待中）
  const delayHeap = []; // { at: visibleAt, id, seq }
  const dlq = [];
  const knownIds = new Set();

  let heapSeq = 0;
  let idSeq = 0;
  const counters = { enqueued: 0, sent: 0, expired: 0, retried: 0, deadLettered: 0, duplicate: 0 };

  function makeEntry(input) {
    const msg = input.msg ?? input;
    const id = msg.id ?? `msg-${(idSeq += 1)}`;
    const decorated = withExpiry({ ...msg, id }, { now });
    const priority = CLASS_PRIORITY[decorated.type] ?? 1;
    return {
      id,
      type: decorated.type,
      priority,
      msg: decorated,
      expiresAt: decorated.expiresAt,
      attempts: 0,
      status: 'ready', // ready | inflight | delayed | dead
      visibleAt: 0,
    };
  }

  // 把到期的延迟消息放回对应车道尾部（tail）
  function releaseDue(at) {
    while (delayHeap.length > 0 && delayHeap[0].at <= at) {
      const node = heapPop(delayHeap);
      const entry = delayed.get(node.id);
      if (!entry) continue;
      delayed.delete(node.id);
      if (isExpired(entry, at)) {
        counters.expired += 1;
        continue;
      }
      entry.status = 'ready';
      entry.visibleAt = 0;
      lanes[entry.priority].push(entry);
    }
  }

  function dropExpiredHead(lane, at) {
    while (lane.length > 0 && isExpired(lane[0], at)) {
      lane.shift();
      counters.expired += 1;
    }
  }

  return {
    enqueue(input) {
      const entry = makeEntry(input);
      if (entry.id != null && knownIds.has(entry.id)) {
        counters.duplicate += 1;
        return { ok: false, reason: 'duplicate', id: entry.id };
      }
      knownIds.add(entry.id);
      counters.enqueued += 1;
      if (isExpired(entry, now())) {
        counters.expired += 1;
        return { ok: false, reason: 'expired', id: entry.id, expiresAt: entry.expiresAt };
      }
      lanes[entry.priority].push(entry);
      return { ok: true, id: entry.id, expiresAt: entry.expiresAt, priority: entry.priority };
    },

    // 取下一条可发送消息：先释放到期重试，再按优先级取车道，车道头部过期即丢
    pop(at = now()) {
      releaseDue(at);
      for (let p = 0; p < lanes.length; p += 1) {
        dropExpiredHead(lanes[p], at);
        const lane = lanes[p];
        if (lane.length > 0) {
          const entry = lane.shift();
          entry.attempts += 1;
          entry.status = 'inflight';
          inflight.set(entry.id, entry);
          return entry;
        }
      }
      return null;
    },

    ack(id) {
      const entry = inflight.get(id);
      if (!entry) return false;
      inflight.delete(id);
      entry.status = 'sent';
      counters.sent += 1;
      return true;
    },

    // 发送失败：退避 + 延迟 + 队尾；TTL 已到或重试次数用尽则终止
    nack(id, { at = now() } = {}) {
      const entry = inflight.get(id);
      if (!entry) return { ok: false, reason: 'not_inflight' };
      inflight.delete(id);

      if (isExpired(entry, at)) {
        entry.status = 'expired';
        counters.expired += 1;
        return { ok: true, outcome: 'expired' };
      }
      if (entry.attempts >= policy.retry.maxAttempts) {
        entry.status = 'dead';
        dlq.push(entry);
        counters.deadLettered += 1;
        return { ok: true, outcome: 'dlq', attempts: entry.attempts };
      }

      const delayMs = backoffDelayMs(entry.attempts - 1, {
        baseMs: policy.retry.baseMs,
        maxDelayMs: policy.retry.maxDelayMs,
        jitter: policy.retry.jitter,
        rng,
      });
      // 退避后若越过过期时间，就没有再发的意义：直接按过期丢弃
      if (at + delayMs >= entry.expiresAt) {
        entry.status = 'expired';
        counters.expired += 1;
        return { ok: true, outcome: 'expired', delayMs };
      }

      entry.status = 'delayed';
      entry.visibleAt = at + delayMs;
      delayed.set(entry.id, entry);
      heapPush(delayHeap, { at: entry.visibleAt, id: entry.id, seq: (heapSeq += 1) });
      counters.retried += 1;
      return { ok: true, outcome: 'retry', delayMs, visibleAt: entry.visibleAt, attempts: entry.attempts };
    },

    // 主动清扫所有车道与延迟堆中的过期消息（生产中由周期 sweeper 调用）
    sweep(at = now()) {
      let removed = 0;
      for (const lane of lanes) {
        const kept = lane.filter((e) => !isExpired(e, at));
        removed += lane.length - kept.length;
        lane.length = 0;
        lane.push(...kept);
      }
      for (const [id, entry] of delayed) {
        if (isExpired(entry, at)) {
          delayed.delete(id);
          removed += 1;
        }
      }
      if (removed > 0) {
        counters.expired += removed;
        delayHeap.length = 0;
        for (const [id, entry] of delayed) {
          heapPush(delayHeap, { at: entry.visibleAt, id, seq: (heapSeq += 1) });
        }
      }
      return removed;
    },

    size() {
      return lanes[0].length + lanes[1].length + delayed.size + inflight.size;
    },
    depth() {
      return this.size();
    },
    readySize() {
      return lanes[0].length + lanes[1].length;
    },
    delayedSize() {
      return delayed.size;
    },
    inflightSize() {
      return inflight.size;
    },
    dlqSize() {
      return dlq.length;
    },
    dlqEntries() {
      return [...dlq];
    },
    stats() {
      return {
        ...counters,
        ready: this.readySize(),
        delayed: delayed.size,
        inflight: inflight.size,
        dlq: dlq.length,
      };
    },
  };
}
