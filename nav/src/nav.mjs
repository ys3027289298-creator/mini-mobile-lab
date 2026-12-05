
// 导航栈：入栈出栈、返回、状态恢复、跳转去重
export function createNavStack() {
  const stack = [{ route: '/', params: {} }];
  return {
    push(route, params = {}) {
      // 连续跳同一页面是误触，直接忽略
      const top = stack[stack.length - 1];
      if (top.route === route) return { ok: false, reason: 'same_route' };
      stack.push({ route, params, at: stack.length });
      return { ok: true, depth: stack.length };
    },
    // replace 不增加栈深，用于登录后跳转
    replace(route, params = {}) {
      stack[stack.length - 1] = { route, params, at: stack.length - 1 };
      return { ok: true, depth: stack.length };
    },
    back() {
      if (stack.length <= 1) return { ok: false, reason: 'at_root' };
      stack.pop();
      return { ok: true, current: stack[stack.length - 1] };
    },
    // 回退 n 层，超过栈深就回到根
    popTo(route) {
      const i = stack.findIndex((s) => s.route === route);
      if (i < 0) return { ok: false, reason: 'not_found' };
      stack.length = i + 1;
      return { ok: true, current: stack[i] };
    },
    get current() { return stack[stack.length - 1]; },
    get depth() { return stack.length; },
    // 快照与恢复：冷启动时还原导航栈
    snapshot() { return stack.map((s) => ({ route: s.route, params: s.params })); },
    restore(snap) {
      if (!Array.isArray(snap) || !snap.length) return { ok: false, reason: 'bad_snapshot' };
      stack.length = 0;
      for (const s of snap) stack.push({ ...s, at: stack.length });
      return { ok: true, depth: stack.length };
    },
  };
}
