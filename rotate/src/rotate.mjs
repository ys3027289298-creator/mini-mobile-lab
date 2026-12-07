
// 旋转：锁定、恢复、过渡、状态保存
export function allow(current, requested) {
  if (!current.lock) return { ok: true, to: requested };
  return { ok: false, reason: "locked", to: current.orientation };
}

// 锁定：锁定时要记住原来的方向，解锁后恢复
export function lock(state, value) {
  if (value) return { ...state, lock: true, before: state.orientation };
  return { ...state, lock: false, orientation: state.before ?? state.orientation };
}

// 过渡：旋转过程有过渡期，过渡期内不响应新的旋转
export function during(state, now, ms = 300) {
  return { busy: now - (state.lastAt ?? 0) < ms, left: Math.max(0, ms - (now - (state.lastAt ?? 0))) };
}

// 保存：旋转会重建页面，状态要存下来，存的内容由需要跨方向保持的字段定出
export function keep(values, fields) {
  const out = {};
  for (const f of fields) if (f in values) out[f] = values[f];
  return out;
}
