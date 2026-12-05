
// 横竖屏：方向判定、切换前校验、布局断点
export function detect(width, height) {
  if (width === height) return 'square';
  return width > height ? 'landscape' : 'portrait';
}

// 允许切换的页面：表单填一半时不该让用户转屏丢内容
export function allowRotate(page, { dirty = false } = {}) {
  if (dirty) return { ok: false, reason: 'unsaved' };
  if (page?.lockOrientation) return { ok: false, reason: 'locked' };
  return { ok: true };
}

// 断点：宽度跨过阈值才换布局，阈值附近要留滞回，否则来回抖
export function breakpoint(width, current, { threshold = 600, hysteresis = 20 } = {}) {
  // 滞回：已经是宽布局的，要明显变窄才切回去；反之亦然
  if (current === 'wide' && width >= threshold - hysteresis) return 'wide';
  if (current === 'narrow' && width <= threshold + hysteresis) return 'narrow';
  return width >= threshold ? 'wide' : 'narrow';
}

// 尺寸变化要防抖，转屏过程中会连续触发
export function createDebounce({ waitMs = 150, now = () => Date.now() } = {}) {
  let last = -Infinity, lastValue = null;
  return (v) => {
    const t = now();
    if (t - last < waitMs) return { applied: false };
    last = t; lastValue = v;
    return { applied: true, value: v };
  };
}
