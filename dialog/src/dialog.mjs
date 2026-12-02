
// 对话框：栈管理、返回键、模态遮罩、确认结果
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
