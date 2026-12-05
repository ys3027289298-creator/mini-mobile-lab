
// 手电筒：开关状态、过热保护、电量保护、与其他相机资源互斥
export function canTurnOn(ctx, { minBattery = 0.15, maxTemp = 45 } = {}) {
  if (ctx.overheated) return { ok: false, reason: 'overheated' };
  if (ctx.temperature >= maxTemp) return { ok: false, reason: 'too_hot', temperature: ctx.temperature };
  if (ctx.battery <= minBattery) return { ok: false, reason: 'low_battery', battery: ctx.battery };
  if (ctx.cameraInUse) return { ok: false, reason: 'camera_busy' };
  return { ok: true };
}

// 自动关：连续开启太久要强制关闭，避免烧坏
export function autoOff(onSince, now, { maxOnMs = 600000 } = {}) {
  if (onSince === null || onSince === undefined) return { off: false };
  const on = now - onSince;
  return { off: on >= maxOnMs, onMs: on };
}

// 亮度：手电筒只有开和关，没有亮度调节；想在应用里调亮度要另走系统接口
export function brightness(level) {
  if (level === 0) return { torch: false };
  return { torch: true, note: 'torch_has_no_level' };
}

// 状态同步：系统可能在后台改掉开关状态，要以系统为准
export function reconcile(appState, systemState) {
  if (appState === systemState) return { changed: false, state: appState };
  return { changed: true, state: systemState, from: appState };
}
