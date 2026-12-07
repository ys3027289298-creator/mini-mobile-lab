
// 安全区：内边距、刘海、键盘、横竖屏
export function insets(screen) {
  const top = screen.notch ? (screen.notchTop ?? 44) : 0;
  const bottom = screen.homeBar ? (screen.homeBarHeight ?? 34) : 0;
  return { top, bottom };
}

// 可用高度：屏幕高减上下安全区再减键盘
export function usable(screen, keyboard = 0) {
  const i = insets(screen);
  return { height: Math.max(0, screen.height - i.top - i.bottom - keyboard) };
}

// 横屏：横屏时刘海在左右，安全区要换边
export function rotate(screen, landscape) {
  if (!landscape) return insets(screen);
  const w = screen.notchWidth ?? 44;
  return { left: screen.notch ? w : 0, right: 0, top: 0, bottom: 0 };
}

// 最小高度：可用高度低于阈值就要滚动，阈值由一行内容的高度定出
export function needsScroll(usableHeight, minContent = 200) {
  return { scroll: usableHeight < minContent, left: usableHeight };
}
