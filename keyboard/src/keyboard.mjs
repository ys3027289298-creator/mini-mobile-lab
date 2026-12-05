
// 键盘适配：遮挡计算、收起时机、工具栏跟随
export function occlusion(viewportHeight, keyboardHeight) {
  if (keyboardHeight <= 0) return { covered: false, visible: viewportHeight };
  return { covered: keyboardHeight > 0, visible: Math.max(0, viewportHeight - keyboardHeight) };
}

// 焦点元素是否被遮住：比较元素底边与可见区高度
export function isCovered(element, { viewportHeight, keyboardHeight, offset = 0 } = {}) {
  const visible = viewportHeight - keyboardHeight;
  return element.bottom - offset > visible;
}

// 滚动量：把元素滚到可见区中部而不是刚好露出，避免用户继续输入又被挡
export function scrollAmount(element, { viewportHeight, keyboardHeight } = {}) {
  const visible = viewportHeight - keyboardHeight;
  if (element.bottom <= visible) return 0;
  const target = visible / 2;
  return Math.max(0, element.bottom - target);
}

// 收起时机：失焦且没有下一个输入目标才收
export function shouldDismiss({ focused, nextFocused, scrollOnly = false }) {
  if (focused) return false;
  if (nextFocused) return false;
  if (scrollOnly) return false;
  return true;
}
