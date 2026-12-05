
// 触感反馈：能力探测、强度降级、省电开关读取、反馈策略取舍

const LEVELS = { light: 1, medium: 2, heavy: 3 };

export function pickLevel(context) {
  const table = { tap: 'light', toggle: 'light', success: 'medium', warning: 'medium', error: 'heavy' };
  return table[context] ?? 'light';
}

// 节流：连续触发时只保留最后一次，避免连续震动耗电
export function createThrottle({ waitMs = 50, now = () => Date.now() } = {}) {
  let last = -Infinity, pending = null;
  return {
    fire(level) {
      const t = now();
      if (t - last < waitMs) { pending = level; return { fired: false }; }
      last = t;
      return { fired: true, level };
    },
    flush() { const p = pending; pending = null; return p; },
  };
}

// 与音效协同：同时播会导致「嗡」的一声被盖住，要么错开要么只留一个
export function coordinate(hapticOn, soundOn, { prefer = 'haptic' } = {}) {
  if (hapticOn && soundOn) return { play: prefer, skip: prefer === 'haptic' ? 'sound' : 'haptic' };
  if (hapticOn) return { play: 'haptic' };
  if (soundOn) return { play: 'sound' };
  return { play: null };
}

// 系统设置：用户关掉之后不该再有任何震动
export function respect(systemEnabled, appEnabled) {
  return !!(systemEnabled && appEnabled);
}

export function rank(level) {
  return LEVELS[level] ?? 0;
}

// ---- 能力探测 ----
// 各系统能给的震动方式不一样：波形（可控时长/节奏）、固定时长单次、音频通道的变通做法、完全没有。
// 实现由「探测到的能力」决定，系统版本号不参与判断。
export function detectCapability(caps = {}) {
  const hasIntensity = typeof caps.intensitySteps === 'number'
    ? caps.intensitySteps > 0
    : caps.intensity === true;
  if (caps.waveform === true) return { impl: 'waveform', canVibrate: true, hasIntensity, route: 'system' };
  if (caps.timed === true) return { impl: 'timed', canVibrate: true, hasIntensity, route: 'system' };
  if (caps.audio === true) return { impl: 'audio', canVibrate: true, hasIntensity, route: 'audio' };
  return { impl: 'none', canVibrate: false, hasIntensity: false, route: null };
}

// 探测判据的量化：预测的实现与实测行为一致的比例。
// 用例形如 { caps: {...}, observed: 'waveform' | 'timed' | 'audio' | 'none' }。
export function detectionAccuracy(cases = []) {
  if (!Array.isArray(cases) || cases.length === 0) return -1;
  let hit = 0;
  for (const c of cases) {
    const d = detectCapability(c.caps ?? c);
    const observed = c.observed ?? (c.observedCanVibrate === true ? 'any' : 'none');
    if (observed === 'any') { if (d.canVibrate) hit++; }
    else if (observed === 'none') { if (!d.canVibrate) hit++; }
    else if (d.impl === observed) hit++;
  }
  return hit / cases.length;
}

// ---- 强度降级 ----
// 只有开关、没有强度的系统会把最轻一档也按最大强度执行，因此降级为「只在关键操作震」。
// 关键操作由「误触的代价」定出：代价高的才值得震。
export const DEFAULT_COSTS = {
  delete: 5, payment: 5, purchase: 4, send: 4, submit: 3, share: 3,
  toggle: 1, navigate: 1, scroll: 0, tap: 0, type: 0,
};

export function misTouchCost(op, costs = {}) {
  return costs[op] ?? DEFAULT_COSTS[op] ?? 0;
}

export function isKeyOperation(op, { minCost = 3, costs = {} } = {}) {
  return misTouchCost(op, costs) >= minCost;
}

// 降级后保留的反馈占比：关键操作数 / 总操作数。用它与目标（如两成）比对。
export function degradationRatio(events = [], { minCost = 3, costs = {} } = {}) {
  const ops = events.map((e) => (typeof e === 'string' ? { op: e } : e));
  if (ops.length === 0) return 0;
  const kept = ops.filter((e) => isKeyOperation(e.op, { minCost, costs })).length;
  return kept / ops.length;
}

// ---- 省电模式 ----
// 部分系统在省电模式下会关掉震动，但接口调用照样返回成功。
// 所以不能拿调用结果当依据，只能读系统的开关状态，并在设置里给出说明。
export function readHapticSwitch(settings = {}, callResult = null) {
  const saver = settings.powerSaver === true;
  const systemEnabled = settings.vibrationEnabled !== false;
  const saverSuppresses = saver && settings.saverSuppressesHaptic !== false;
  const allowed = systemEnabled && !saverSuppresses;
  const reason = !systemEnabled ? 'system_off' : saverSuppresses ? 'power_saver' : null;
  const explanation = reason === 'system_off'
    ? '系统震动已关闭，请到系统设置里开启'
    : reason === 'power_saver'
      ? '省电模式会关闭震动，反馈可能没有；可关闭省电模式，或只在关键操作上反馈'
      : null;
  // callResult 仅为诊断用：即使它返回 ok，只要系统开关是关的就不能当作震了。
  const callReported = callResult ? callResult.ok === true : null;
  return {
    allowed, reason, saver, systemEnabled, explanation,
    callReported,
    mismatch: callReported === true && !allowed,
  };
}

// 预测开关与实测是否一致的比例，用于校验「读系统开关」这条结论。
export function powerSaverAccuracy(cases = []) {
  if (!Array.isArray(cases) || cases.length === 0) return -1;
  let hit = 0;
  for (const c of cases) {
    const r = readHapticSwitch(c.settings ?? {}, c.callOk === false ? { ok: false } : { ok: true });
    if (r.allowed === (c.observedVibrate === true)) hit++;
  }
  return hit / cases.length;
}

// 一次操作该不该震、用哪种实现、什么强度
export function planFeedback(op, ctx = {}) {
  const caps = detectCapability(ctx.caps ?? {});
  const sw = readHapticSwitch(ctx.settings ?? {}, ctx.callResult);
  if (!caps.canVibrate) return { vibrate: false, reason: 'no_capability', impl: 'none', switch: sw };
  if (!sw.allowed) return { vibrate: false, reason: sw.reason, impl: caps.impl, switch: sw };
  if (!respect(sw.systemEnabled, ctx.appEnabled !== false)) {
    return { vibrate: false, reason: 'app_off', impl: caps.impl, switch: sw };
  }
  const key = isKeyOperation(op, { minCost: ctx.minCost ?? 3, costs: ctx.costs });
  if (!caps.hasIntensity && !key) {
    return { vibrate: false, reason: 'intensity_unsupported', impl: caps.impl, key: false, switch: sw };
  }
  const level = caps.hasIntensity ? (ctx.level ?? pickLevel(ctx.context ?? op)) : null;
  return {
    vibrate: true, impl: caps.impl, level, key,
    onOff: !caps.hasIntensity,
    degraded: !caps.hasIntensity,
    switch: sw,
  };
}

// ---- 两种策略的取舍 ----
// 「每个操作都震」与「只在结果性操作上震」各算一次反馈强度与打扰程度，按这两项排序选一个。
// 反例：所有点击都震，存在感最强，但用户很快会去设置里关掉；因此用净分 strength - disturbance 排序。
const COST_SCALE = 5;

function normalizeEvent(e) {
  return typeof e === 'string' ? { op: e } : e;
}

export function strategyScores(events = [], { minCost = 3, costs = {}, intensity = true } = {}) {
  const ops = events.map(normalizeEvent);
  const empty = (strategy) => ({ strategy, strength: 0, disturbance: 0, net: 0, count: 0 });
  if (ops.length === 0) {
    return { every: empty('every'), result: empty('result'), pick: 'result', ranked: ['result', 'every'] };
  }
  const score = (strategy) => {
    let strength = 0, disturbance = 0, count = 0;
    for (const e of ops) {
      const cost = misTouchCost(e.op, costs);
      const key = cost >= minCost;
      // 没有强度控制时，「每个都震」也只能落到关键操作上，两种策略就等价了。
      const on = strategy === 'every' ? (intensity ? true : key) : key;
      if (!on) continue;
      count++;
      const level = e.level ?? pickLevel(e.context ?? e.op);
      strength += rank(level) / 3;
      disturbance += 1 + (1 - Math.min(1, cost / COST_SCALE));
    }
    return {
      strategy,
      count,
      strength: strength / ops.length,
      disturbance: disturbance / ops.length,
      net: (strength - disturbance) / ops.length,
    };
  };
  const every = score('every');
  const result = score('result');
  // 先比净分，再比强度，再比打扰更低；完全相同时偏向反馈更少的 result。
  const ranked = [every, result].sort((a, b) => (
    b.net - a.net
    || b.strength - a.strength
    || a.disturbance - b.disturbance
    || (a.strategy === 'result' ? -1 : 1)
  ));
  return { every, result, pick: ranked[0].strategy, ranked: ranked.map((s) => s.strategy) };
}

// 重放：同一串操作、同一串时间戳必须得到同样的反馈次数。
// 时钟从事件本身推进，不读 Date.now，避免重放结果依赖运行时刻。
export function replay(events = [], ctx = {}, { waitMs = 50 } = {}) {
  let clock = 0;
  const th = createThrottle({ waitMs, now: () => clock });
  const fired = [];
  for (const raw of events) {
    const e = normalizeEvent(raw);
    if (typeof e.at === 'number') clock = e.at;
    else clock += 1;
    const plan = planFeedback(e.op, ctx);
    if (!plan.vibrate) continue;
    const r = th.fire(plan.level ?? 'on');
    if (r.fired) fired.push({ at: clock, op: e.op, impl: plan.impl, level: plan.level ?? 'on' });
  }
  return { count: fired.length, events: fired };
}

// 三个判据的误差口径：预估与实测的相对误差不超过两成。
export const DEFAULT_TOLERANCE = 0.2;

export function withinTolerance(estimate, actual, tol = DEFAULT_TOLERANCE) {
  if (actual === 0) return estimate === 0;
  return Math.abs(estimate - actual) / Math.abs(actual) <= tol;
}
