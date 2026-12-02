
// 对话框：栈管理、返回键、模态遮罩、确认结果

// 用户能感知的延迟阈值（毫秒）。超过这个时间界面还没有本地反馈，用户就会觉得「卡住」。
// 关闭对话框的本地状态更新是同步的，耗时远低于此值；网络往返不允许进入关闭耗时。
export const PERCEIVED_FEEDBACK_MS = 100;

// 关闭来源：同一次关闭在不同入口下带来不同的语义与上报 outcome
export const CLOSE_SOURCES = Object.freeze({
  CANCEL_BUTTON: 'cancel_button', // 点「取消」
  CONFIRM_BUTTON: 'confirm_button', // 点主按钮（确认）
  BACK_PAGE: 'back_page', // 路径 A：返回事件传到了页面，页面拦截后关对话框
  BACK_SYSTEM: 'system_back', // 路径 B：系统/原生层先关掉了对话框，回调同步栈
  MASK: 'mask', // 点遮罩
  ESC: 'esc', // 键盘 Esc
});

// 关闭结果三态，与 confirmResult 对齐：确认 / 取消 / 其他关闭（返回、遮罩、系统）
export const CLOSE_KINDS = Object.freeze({
  OK: 'ok',
  CANCEL: 'cancel',
  DISMISS: 'dismiss',
});

// 关闭耗时模型（题目给定的分界）：
//   T_close = T_local_commit（本地状态更新的耗时）
// 「告诉服务端用户取消了」是关闭之后才发出的异步请求，其网络往返 T_rtt 不在 T_close 内。
export function closeDurationMs(localUpdateMs) {
  return localUpdateMs;
}

// 本地反馈是否落在用户可感知阈值内（默认 100ms）
export function feedbackWithinBudget(localUpdateMs, budgetMs = PERCEIVED_FEEDBACK_MS) {
  return closeDurationMs(localUpdateMs) <= budgetMs;
}

// 默认高精度时钟；Node 18 / 现代浏览器都有全局 performance
export function defaultHrNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

// 同步测量一次本地状态更新的耗时，返回 { value, ms }；测试可注入手动时钟
export function measureSync(fn, now = defaultHrNow) {
  const t0 = now();
  const value = fn();
  const ms = now() - t0;
  return { value, ms };
}

export function createDialogStack() {
  const stack = [];
  return {
    open(dlg) {
      if (stack.some((d) => d.id === dlg.id)) return { ok: false, reason: 'already_open' };
      stack.push({ ...dlg, at: stack.length });
      return { ok: true, depth: stack.length };
    },
    // 关闭只关最上面的，不能从中间抽
    close(id) {
      const top = stack[stack.length - 1];
      if (!top) return { ok: false, reason: 'empty' };
      if (id && top.id !== id) return { ok: false, reason: 'not_top' };
      stack.pop();
      return { ok: true, closed: top.id, depth: stack.length };
    },
    // 返回键：有对话框就关对话框，没有才退出页面
    onBack() {
      if (stack.length) return { action: 'close_dialog', id: stack[stack.length - 1].id };
      return { action: 'navigate_back' };
    },
    get top() { return stack[stack.length - 1] ?? null; },
    get depth() { return stack.length; },
    get modal() { return stack.some((d) => d.modal); },
  };
}

// 确认结果：三态，取消与拒绝要区分
export function confirmResult(kind) {
  if (kind === 'ok') return { confirmed: true, cancelled: false };
  if (kind === 'cancel') return { confirmed: false, cancelled: true };
  return { confirmed: false, cancelled: false };
}
