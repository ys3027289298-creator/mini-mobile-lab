
// 多尺寸适配：dp/px 换算、安全区、缩放回退
export function dpToPx(dp, density) {
  if (!(density > 0)) return -1;
  return Math.round(dp * density);
}
export function pxToDp(px, density) {
  if (!(density > 0)) return -1;
  return px / density;
}
// 设计稿按 375 宽出，实际屏宽不同要按比例缩放
export function scaleFromDesign(designPx, designWidth, screenWidth, { min = 0.8, max = 1.4 } = {}) {
  if (!(designWidth > 0) || !(screenWidth > 0)) return -1;
  const s = screenWidth / designWidth;
  return Math.round(designPx * Math.min(max, Math.max(min, s)));
}
// 刘海屏：内容要避开安全区，且不能为负
export function safeInset(insets) {
  const o = {};
  for (const k of ['top', 'bottom', 'left', 'right']) {
    const v = Number(insets?.[k] ?? 0);
    o[k] = Number.isFinite(v) && v > 0 ? v : 0;
  }
  return o;
}
export function contentBox(screen, insets) {
  const i = safeInset(insets);
  const w = screen.w - i.left - i.right;
  const h = screen.h - i.top - i.bottom;
  return { w: Math.max(0, w), h: Math.max(0, h) };
}
