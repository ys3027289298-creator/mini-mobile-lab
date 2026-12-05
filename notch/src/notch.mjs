
// 安全区：内边距计算、横竖屏切换、遮挡判定
export function insets(env, orientation = 'portrait') {
  const base = { top: env.top ?? 0, right: env.right ?? 0, bottom: env.bottom ?? 0, left: env.left ?? 0 };
  // 横屏时顶部与侧边的安全区含义会互换
  if (orientation === 'landscape') {
    return { top: Math.max(base.top, base.left), right: base.bottom, bottom: base.right, left: Math.max(base.left, base.top) };
  }
  return base;
}

// 可用区域：宽高各减去两侧安全区
export function usable(view, inset) {
  return {
    width: Math.max(0, view.width - inset.left - inset.right),
    height: Math.max(0, view.height - inset.top - inset.bottom),
  };
}

// 元素是否落在安全区内：完全在里面才算，压线也算越界
export function withinSafe(rect, inset, view) {
  return rect.x >= inset.left && rect.y >= inset.top
    && rect.x + rect.width <= view.width - inset.right
    && rect.y + rect.height <= view.height - inset.bottom;
}

// 动画期间安全区会变，要防抖，否则横竖屏切换时元素会跳
export function createDebounce({ waitMs = 100, now = () => Date.now() } = {}) {
  let last = -Infinity, pending = null;
  return {
    push(v) {
      const t = now();
      if (t - last >= waitMs) { last = t; pending = v; return { applied: true, value: v }; }
      pending = v;
      return { applied: false };
    },
    flush() { const v = pending; pending = null; return v; },
  };
}
