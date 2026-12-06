
// 手电筒：客户端开关、系统状态同步、后台超时、温度分档关断、灯珠资源互斥。
// 状态不能只记在按钮上：误触后屏幕熄灭，按钮上的状态看不见，灯却还亮着。
// 真实状态放共享 store，屏幕熄灭后由后台任务继续检查。

// 阈值集中定义，随版本发布一起更新，不要散落到调用方。
export const THRESHOLDS = Object.freeze({
  version: '2026.12',
  maxOnMs: 600000, // 连续开启上限，按灯珠散热能力实测；到点强制关灯
  warnRatio: 0.9, // 到上限前先提醒，避免夜里走路突然黑掉
  hotTemp: 42, // 电池耐受限值：到这一档先降功率
  cutoffTemp: 48, // 再高直接关断
  minBattery: 0.15,
  cooldownMs: 60000, // 热关断后的冷却期，期间不许再开
});

// 互斥表：任意两项列在一起就不能同时占用。
export const MUTEX_TABLE = Object.freeze({
  torch: Object.freeze(['camera', 'flash', 'fill_light', 'video_light']),
  camera: Object.freeze(['torch']), // 拍照时手电筒让位；闪光灯本身仍可用
  flash: Object.freeze(['torch', 'fill_light', 'video_light']),
  fill_light: Object.freeze(['torch', 'flash', 'video_light']),
  video_light: Object.freeze(['torch', 'flash', 'fill_light']),
});

function resolve(opts = {}) {
  return { ...THRESHOLDS, ...opts };
}

// 开灯前检查：过热、冷却期、温度、电量、相机占用、灯珠互斥
export function canTurnOn(ctx = {}, opts = {}) {
  const t = resolve(opts);
  if (ctx.overheated) return { ok: false, reason: 'overheated' };
  if (ctx.cooledUntil && ctx.now != null && ctx.now < ctx.cooledUntil) {
    return { ok: false, reason: 'cooling', until: ctx.cooledUntil };
  }
  if (ctx.temperature >= t.cutoffTemp) {
    return { ok: false, reason: 'too_hot', action: 'cutoff', temperature: ctx.temperature };
  }
  if (ctx.temperature >= t.hotTemp) {
    return { ok: false, reason: 'too_hot', action: 'step_down', temperature: ctx.temperature };
  }
  if (ctx.battery <= t.minBattery) return { ok: false, reason: 'low_battery', battery: ctx.battery };
  if (ctx.cameraInUse) return { ok: false, reason: 'camera_busy' };
  const { conflicts } = requestUse('torch', ctx.activeLed ?? [], t.table ?? MUTEX_TABLE);
  if (conflicts.length) return { ok: false, reason: 'led_busy', conflicts };
  return { ok: true };
}

// 自动关：连续开启时长达到上限就强制关灯。到上限前先给 warn，夜里走路有心理准备。
export function autoOff(onSince, now, opts = {}) {
  const t = resolve(opts);
  if (onSince === null || onSince === undefined) {
    return { off: false, warn: false, onMs: 0, leftMs: t.maxOnMs };
  }
  const onMs = Math.max(0, now - onSince);
  const warnAt = t.warnAtMs ?? t.maxOnMs * t.warnRatio;
  const off = onMs >= t.maxOnMs;
  return { off, warn: !off && onMs >= warnAt, onMs, leftMs: Math.max(0, t.maxOnMs - onMs) };
}

// 温度分档：系统降频不会关灯，必须自己监听温度；先降档，再关断。
// 阈值按电池耐受限值定出。档位 2 全功率、1 降档、0 关断。
export function thermalAction(temperature, opts = {}) {
  const t = resolve(opts);
  if (!Number.isFinite(temperature)) return { action: 'unknown', level: null, temperature };
  if (temperature >= t.cutoffTemp) return { action: 'cutoff', level: 0, temperature };
  if (temperature >= t.hotTemp) return { action: 'step_down', level: 1, temperature };
  return { action: 'normal', level: 2, temperature };
}

// 亮度：应用层只有开和关，没有调亮度接口；过热降档走系统灯控接口
export function brightness(level) {
  if (level === 0) return { torch: false };
  return { torch: true, note: 'torch_has_no_level' };
}

// 状态同步：系统可能在后台改掉开关状态，要以系统为准
export function reconcile(appState, systemState) {
  if (appState === systemState) return { changed: false, state: appState };
  return { changed: true, state: systemState, from: appState };
}

// 互斥判断：表里任意两项只要列在一起就不能同时占用
export function conflictsWith(a, b, table = MUTEX_TABLE) {
  if (a === b) return false;
  return (table[a]?.includes(b) ?? false) || (table[b]?.includes(a) ?? false);
}

// 申请占用：返回冲突项和让位后的占用列表；拍照取闪光灯时 torch 出现在 conflicts 里
export function requestUse(resource, held = [], table = MUTEX_TABLE) {
  const list = [...new Set(Array.isArray(held) ? held : [])].filter((h) => h !== resource);
  const conflicts = list.filter((h) => conflictsWith(resource, h, table));
  return {
    ok: conflicts.length === 0,
    conflicts,
    nextHeld: [...list.filter((h) => !conflicts.includes(h)), resource],
  };
}

export function initialState() {
  return { on: false, since: null, level: 0, cooledUntil: 0, reason: null };
}

function offState(state, reason, cooledUntil = state.cooledUntil) {
  return { ...state, on: false, since: null, level: 0, reason, cooledUntil };
}

// 客户端命令 on / off / toggle：结果由返回的 state 决定，按钮不自己记状态
export function applyCommand(state, action, ctx = {}, opts = {}) {
  const t = resolve(opts);
  const now = ctx.now ?? 0;
  if (action === 'toggle') action = state.on ? 'off' : 'on';
  if (action === 'off') {
    return state.on
      ? { state: offState(state, 'user'), actions: ['system_off'], blocked: null }
      : { state, actions: [], blocked: null };
  }
  if (action !== 'on') return { state, actions: [], blocked: 'unknown_command' };
  if (state.on) return { state, actions: [], blocked: null };

  const check = canTurnOn({ ...ctx, now, cooledUntil: state.cooledUntil }, t);
  if (!check.ok) return { state, actions: [], blocked: check.reason, detail: check };
  return {
    state: { ...state, on: true, since: now, level: 2, reason: null, cooledUntil: state.cooledUntil <= now ? 0 : state.cooledUntil },
    actions: ['system_on'],
    blocked: null,
  };
}

// 后台任务：屏幕熄灭后也要周期调用，负责超时、温度、互斥和系统状态同步
export function backgroundCheck(state, ctx = {}, opts = {}) {
  const t = resolve(opts);
  const now = ctx.now ?? 0;
  if (!state.on) return { state, actions: [], blocked: null, warn: false };

  // 系统状态为准：系统已经关了，客户端必须跟随
  if (ctx.systemOn === false) return { state: offState(state, 'system'), actions: ['system_off'], blocked: null, warn: false };

  const actions = [];

  // 温度：过热先降档，再关断，并进入冷却期
  if (Number.isFinite(ctx.temperature)) {
    const th = thermalAction(ctx.temperature, opts);
    if (th.action === 'cutoff') {
      return {
        state: offState(state, 'overheat', now + t.cooldownMs),
        actions: ['thermal_cutoff', 'system_off'],
        blocked: null,
        warn: false,
        temperature: ctx.temperature,
      };
    }
    if (th.action === 'step_down' && state.level > 1) {
      state = { ...state, level: 1, reason: 'thermal_step_down' };
      actions.push('step_down');
    }
    // 温度回落再恢复全功率，否则降档会一直卡着
    if (th.action === 'normal' && state.level === 1 && state.reason === 'thermal_step_down') {
      state = { ...state, level: 2, reason: null };
      actions.push('step_up');
    }
  }

  // 互斥：拍照或闪光灯占用时，手电筒自动让位
  const { conflicts } = requestUse('torch', ctx.activeLed ?? [], t.table ?? MUTEX_TABLE);
  if (conflicts.length) return { state: offState(state, 'led_conflict'), actions: ['led_release', 'system_off'], blocked: null, warn: false, conflicts };

  // 超时：按连续开启时长，到上限强制关灯
  const ao = autoOff(state.since, now, t);
  if (ao.off) return { state: offState(state, 'timeout'), actions: ['timeout_off', 'system_off'], blocked: null, warn: false, onMs: ao.onMs };
  if (ao.warn) actions.push('warn');

  return { state, actions, blocked: null, warn: ao.warn, leftMs: ao.leftMs, onMs: ao.onMs };
}

// 状态机：按钮命令、后台检查、系统同步收在一处；时钟和系统适配可替换
export function createTorch({ thresholds, table = MUTEX_TABLE, now = () => Date.now(), system = null } = {}) {
  let state = initialState();
  const opts = { ...resolve(thresholds), table };

  function push(action) {
    if (typeof system?.setTorch !== 'function') return;
    if (action === 'system_on' || action === 'system_off' || action === 'step_down' || action === 'step_up') system.setTorch(state.on, { ...state });
  }
  function commit(result) {
    const wasOn = state.on;
    state = result.state;
    for (const a of result.actions) push(a);
    return { ...result, state: { ...state }, wasOn };
  }

  return {
    getState() { return { ...state }; },
    command(action, ctx = {}) { return commit(applyCommand(state, action, { ...ctx, now: ctx.now ?? now() }, opts)); },
    tick(ctx = {}) { return commit(backgroundCheck(state, { ...ctx, now: ctx.now ?? now() }, opts)); },
    sync(systemOn, ctx = {}) {
      const rec = reconcile(state.on, systemOn);
      if (!rec.changed) return { state: { ...state }, changed: false, actions: [] };
      const at = ctx.now ?? now();
      state = systemOn ? { ...state, on: true, since: at, level: 2, reason: 'system' } : offState(state, 'system');
      if (typeof system?.setTorch === 'function') system.setTorch(state.on, { ...state });
      return { state: { ...state }, changed: true, actions: systemOn ? ['system_on'] : ['system_off'] };
    },
  };
}
