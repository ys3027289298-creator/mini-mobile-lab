// 自绘遮罩的焦点管理：原生对话框由系统托管焦点，自绘层必须自己保证
// 1) 打开时把焦点移入对话框；2) Tab/Shift+Tab 在对话框内循环（焦点陷阱）；
// 3) 关闭后把焦点还给触发元素。这里是与 DOM 无关的纯模型，真实适配层把
//    focusable 选择器结果和 element.focus() 接到同一组语义上。

export function createFocusManager() {
  let focusables = []; // 按 Tab 顺序排列的可聚焦元素 id
  let index = -1; // 当前焦点在 focusables 中的位置，-1 表示对话框内无焦点
  let externalFocus = null; // 打开对话框前页面上的触发元素 id

  return {
    // 设置对话框内可聚焦元素（按钮、勾选框、输入框…），并把焦点放到第一个
    setFocusables(ids, { focusFirst = true } = {}) {
      focusables = [...ids];
      index = focusFirst && focusables.length ? 0 : -1;
      return { ok: true, count: focusables.length, focused: this.focused };
    },
    get focusables() {
      return [...focusables];
    },
    get focused() {
      return index >= 0 && index < focusables.length ? focusables[index] ?? null : null;
    },
    get externalFocus() {
      return externalFocus;
    },
    focus(id) {
      const i = focusables.indexOf(id);
      if (i < 0) return { ok: false, reason: 'not_focusable' };
      index = i;
      return { ok: true, focused: id };
    },
    focusFirst() {
      if (!focusables.length) return { ok: false, reason: 'empty' };
      index = 0;
      return { ok: true, focused: focusables[0] };
    },
    // Tab 循环：到末尾回第一个；Shift+Tab 反向，到开头跳末尾
    tab(shift = false) {
      if (!focusables.length) return { ok: false, reason: 'empty' };
      if (index < 0) index = shift ? focusables.length - 1 : 0;
      else if (shift) index = index <= 0 ? focusables.length - 1 : index - 1;
      else index = (index + 1) % focusables.length;
      return { ok: true, focused: focusables[index] };
    },
    // 打开对话框前记住触发元素（如「取消」按钮本身或入口卡片）
    rememberExternal(id) {
      externalFocus = id ?? null;
      return externalFocus;
    },
    // 关闭对话框后归还焦点；触发元素已不存在时返回 no_saved_focus，由适配层兜底到页面容器
    restoreExternal() {
      const target = externalFocus;
      externalFocus = null;
      return target ? { ok: true, focused: target } : { ok: false, reason: 'no_saved_focus' };
    },
    // 测试/重放用：序列化为纯数据
    snapshot() {
      return { focusables: [...focusables], focused: this.focused, externalFocus };
    },
  };
}

// 模态对话框的标准焦点编排：open 时记录外部焦点并移入，close 时归还。
// 返回的两个钩子由控制器/视图层在 open 与 close 提交后调用。
export function createDialogFocusScope() {
  const fm = createFocusManager();
  return {
    fm,
    onOpen({ triggerId = null, focusableIds = [] } = {}) {
      fm.rememberExternal(triggerId);
      fm.setFocusables(focusableIds);
      return fm.snapshot();
    },
    onClose() {
      return fm.restoreExternal();
    },
  };
}
