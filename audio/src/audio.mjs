
// 音频：焦点抢占、混音策略、中断恢复
export function requestFocus(current, want, { mixable = false } = {}) {
  if (!current) return { granted: true, duck: null };
  if (current === want) return { granted: true, duck: null };
  if (mixable) return { granted: true, duck: null, mixed: true };
  // 短音可以压低别人的音量，长音通常要直接抢
  if (want === 'transient') return { granted: true, duck: current };
  return { granted: false, reason: 'busy', holder: current };
}

// 恢复：被抢占的一方要记住位置，回来时继续而不是从头
export function resume(state) {
  if (!state.wasPlaying) return { play: false, reason: 'was_not_playing' };
  return { play: true, position: state.position ?? 0 };
}

// 中断：来电之类的系统中断必须先暂停，不能只降低音量
export function onInterrupt(kind) {
  if (kind === 'pause') return { action: 'pause', resume: true };
  if (kind === 'duck') return { action: 'duck', resume: false };
  return { action: 'none' };
}

// 音量：系统音量与应用音量是相乘关系，不是相加
export function effective(system, app) {
  return Math.max(0, Math.min(1, system)) * Math.max(0, Math.min(1, app));
}
