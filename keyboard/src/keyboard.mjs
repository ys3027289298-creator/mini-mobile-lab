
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

// 键盘高度的取值方式：只认系统键盘通知上报的实际帧，不写死常量。
// 候选栏/工具栏已经包含在系统帧高度里，不用再额外加一截。
// 平台来源：iOS UIKeyboardWillChangeFrameNotification 的 UIKeyboardFrameEndUserInfoKey；
// Android WindowInsetsCompat.getInsets(ime())；Web visualviewport 变化事件。
// 各平台坐标先归一到屏幕坐标系，再夹取到屏幕内；帧高为 0 视为已收起，返回 null。
export function keyboardFrameFromNotification(n, { screen = null, platform = 'generic' } = {}) {
  if (!n) return null;
  let f;
  if (platform === 'android') {
    // ime inset 给的是四边，换算成矩形
    const ime = n.ime;
    if (!ime) return null;
    f = { x: ime.left, y: ime.top, w: ime.right - ime.left, h: ime.bottom - ime.top };
  } else if (platform === 'web') {
    // visualViewport：键盘弹起后可见高度变小，键盘矩形从可见区底铺到屏幕底
    const vv = n.visualViewport ?? n;
    if (!screen || !(vv.height >= 0)) return null;
    const top = (vv.offsetTop ?? 0) + vv.height;
    f = { x: vv.offsetLeft ?? 0, y: top, w: vv.width, h: screen.h - top };
  } else {
    // iOS 直接给 CGRect（窗口坐标，native 侧已旋正到屏幕坐标）
    f = n.frame ?? n;
  }
  const nums = [f?.x, f?.y, f?.w, f?.h];
  if (!nums.every(Number.isFinite) || f.h <= 0) return null;
  const x1 = Math.max(0, f.x);
  const y1 = Math.max(0, f.y);
  const x2 = screen ? Math.min(screen.w, f.x + f.w) : f.x + f.w;
  const y2 = screen ? Math.min(screen.h, f.y + f.h) : f.y + f.h;
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

// 从通知帧取键盘高度
export function keyboardHeight(frame) {
  return frame ? frame.h : 0;
}

// 可见区：用键盘帧与容器矩形相交求，不能用「屏幕高度减键盘高度」。
// 横屏、容器带安全区偏移、键盘帧不贴屏边时，减法都会算错；相交只依赖同一坐标系下的真实矩形。
// 只处理底部遮挡（侧挂/浮动键盘不改容器尺寸，不在此模型内）。
export function visibleRegion(frame, container) {
  if (!container) return null;
  if (!frame) return { x: container.x, y: container.y, w: container.w, h: container.h };
  const coverTop = Math.max(frame.y, container.y);
  const coverBottom = Math.min(frame.y + frame.h, container.y + container.h);
  if (coverBottom <= coverTop) return { x: container.x, y: container.y, w: container.w, h: container.h };
  return { x: container.x, y: container.y, w: container.w, h: Math.max(0, coverTop - container.y) };
}

// 光标的判定：多行输入框要按光标位置滚，不能按整个输入框滚——
// 框进了可见区不代表第三行的光标也进了。
// 有直接接口时用直接接口返回的光标矩形（Android Layout.getLineTop/getPrimaryHorizontal、
// Web SelectionRangeRect、iOS selectedTextRange 的 firstRect）；
// 没有直接接口时按行测量：输入框顶 + 行号 × 行高。
export function measureCaret({ directRect = null, inputTop = 0, lineIndex = 0, lineHeight = 0 } = {}) {
  if (directRect && [directRect.top, directRect.bottom].every(Number.isFinite)) {
    return { top: directRect.top, bottom: directRect.bottom, source: 'direct' };
  }
  const top = inputTop + lineIndex * lineHeight;
  return { top, bottom: top + lineHeight, source: 'measured' };
}

// 光标所在行：先数换行符，自动换行再按每行可容字符数折行
export function caretLine(text, offset, { charsPerLine = Infinity } = {}) {
  const upto = String(text ?? '').slice(0, Math.max(0, offset));
  let line = 0;
  for (const ch of upto) if (ch === '\n') line += 1;
  if (Number.isFinite(charsPerLine) && charsPerLine > 0) {
    for (const seg of upto.split('\n')) line += Math.floor(seg.length / charsPerLine);
  }
  return line;
}

// 按光标算滚动量：目标是可见区中部，量 = 光标底边 − 可见区高度的一半。
// caret 在内容坐标系，visible 在容器坐标系，scrollTop 是当前滚动位置。
// 取舍：滚到中部是「露得多」与「上下文被推走」的折中，不贴可见区上沿。
export function caretScrollAmount(caret, visible, { scrollTop = 0 } = {}) {
  if (!caret || !visible || !(visible.h > 0)) return 0;
  const desired = caret.bottom - visible.h / 2;
  return Math.max(0, desired - scrollTop);
}

// 光标当前是否仍被键盘遮住
export function isCaretCovered(caret, visible, { scrollTop = 0 } = {}) {
  if (!caret || !visible) return false;
  return caret.bottom - scrollTop > visible.h;
}

// 两种做法对照，按实现成本与视觉连贯性打分（1-5，越高越好）排序选一个：
// - scroll-page 滚整个页面：内容自然跟随、上下文不断，但要管整页滚动与位置恢复，成本高
// - lift-input 输入框自己上移：实现简单，但脱离文档流，可能遮住上面的内容
// 平分按名字字典序，保证同样输入排序稳定
const DEFAULT_STRATEGY_SCORES = {
  'scroll-page': { cost: 3, coherence: 5 },
  'lift-input': { cost: 5, coherence: 2 },
};
export function chooseStrategy(scores = DEFAULT_STRATEGY_SCORES, { weights = { cost: 0.5, coherence: 0.5 } } = {}) {
  const ranked = Object.entries(scores)
    .map(([name, s]) => ({
      name,
      cost: s.cost,
      coherence: s.coherence,
      total: s.cost * weights.cost + s.coherence * weights.coherence,
    }))
    .sort((a, b) => (b.total - a.total) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ranked, pick: ranked[0]?.name ?? null };
}

// 三个结论（键盘高度、滚动目标位置、光标位置）与平台实测值的误差不得超过两成
export function withinTolerance(actual, expected, ratio = 0.2) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || !(ratio >= 0)) return false;
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) <= Math.abs(expected) * ratio;
}

// 确定性重放：事件序列纯函数累积，无随机、无时钟，
// 同一串输入重放两次必须得到完全相同的位置。
// 事件：{ type:'keyboard', frame, platform } / { type:'selection', measurement } / { type:'scroll', delta }
export function reduceLayout(events, initial = {}) {
  const state = {
    screen: initial.screen ?? null,
    container: initial.container ?? null,
    keyboardFrame: null,
    caret: null,
    scrollTop: initial.scrollTop ?? 0,
  };
  const steps = [];
  for (const e of events ?? []) {
    if (e.type === 'keyboard') {
      state.keyboardFrame = keyboardFrameFromNotification(e, { screen: state.screen, platform: e.platform });
    } else if (e.type === 'selection') {
      state.caret = measureCaret(e.measurement ?? {});
    } else if (e.type === 'scroll') {
      state.scrollTop = Math.max(0, state.scrollTop + (e.delta ?? 0));
    }
    const visible = visibleRegion(state.keyboardFrame, state.container);
    const delta = state.caret && visible
      ? caretScrollAmount(state.caret, visible, { scrollTop: state.scrollTop })
      : 0;
    steps.push({ type: e.type, visible, delta, targetScrollTop: state.scrollTop + delta });
  }
  return { state, steps };
}
