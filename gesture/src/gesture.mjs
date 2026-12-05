
// 手势识别：点击/长按/滑动/缩放，阈值与误判
export function createRecognizer({ tapMs = 200, tapSlop = 8, longPressMs = 500, swipeMin = 40 } = {}) {
  let start = null;
  return {
    down(x, y, t) { start = { x, y, t }; },
    up(x, y, t) {
      if (!start) return { type: 'none' };
      const dt = t - start.t;
      const dx = x - start.x, dy = y - start.y;
      const dist = Math.hypot(dx, dy);
      const s = start; start = null;
      if (dt <= tapMs && dist <= tapSlop) return { type: 'tap', x, y };
      if (dist >= swipeMin) {
        const horizontal = Math.abs(dx) >= Math.abs(dy);
        return { type: 'swipe', dir: horizontal ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'), dist };
      }
      return { type: 'none' };
    },
    // 长按要在按下未抬起时判断
    checkLongPress(t) {
      if (!start) return false;
      return t - start.t >= longPressMs;
    },
    cancel() { start = null; },
  };
}

// 双指缩放：以两指距离比算倍率，带上下限
export function pinchScale(prev, next, { min = 0.5, max = 3 } = {}) {
  const d1 = Math.hypot(prev[0].x - prev[1].x, prev[0].y - prev[1].y);
  const d2 = Math.hypot(next[0].x - next[1].x, next[0].y - next[1].y);
  if (d1 <= 0) return 1;
  const s = d2 / d1;
  return Math.min(max, Math.max(min, s));
}
