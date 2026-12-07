
// 缩放：比例、锚点、边界、复位
export function scale(current, factor, { min = 1, max = 4 } = {}) {
  return Math.min(max, Math.max(min, current * factor));
}

// 锚点：以手指位置为中心缩放，偏移要跟着按比例调整
export function anchor(offset, ratio, at) {
  return at - (at - offset) * ratio;
}

// 边界：缩放后内容不能露出空白，超出的位移要夹住
export function clamp(offset, contentSize, viewSize) {
  const max = Math.max(0, contentSize - viewSize);
  return Math.min(0, Math.max(-max, offset));
}

// 复位：双击复位到原始比例，比例是一
export function reset() {
  return { scale: 1, x: 0, y: 0 };
}
