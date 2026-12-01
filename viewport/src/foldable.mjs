// 折叠屏尺寸变化：监听时机、防抖窗口、双断点滞回
//
// 启动时量一次宽度、之后再也不更新，折叠展开就还是按外屏宽度渲染。
// 修法是监听系统尺寸回调，但三个参数不能拍脑袋：
// 1. 监听时机：启动时（首帧前）同步量一次并挂回调，之后每次系统尺寸回调都采样，
//    回到前台再补量一次（折叠可能发生在后台，回调会丢）。不按帧轮询。
// 2. 防抖窗口 350ms：折叠/展开动画实测约 300ms（Material medium2、旋转约 283ms），
//    再留 50ms 沉降。动画期间回调会连续触发，每来一次就重置计时，动画停了才重排。
//    连续不断触发时用 maxWait（2 个窗口）兜底，保证不会永远挂着。
// 3. 滞回区 16dp：尺寸测量抖动幅度约 ±8dp，两套断点各让一半。
//    折叠态 → 展开态要 ≥ 608dp；展开态 → 折叠态要 ≤ 592dp。边界附近来回抖不会切布局。
//
// 所有判定只用取整后的 dp 与显式时间戳，没有随机数，同一段回调序列重放结果一致。

export const FOLD = Object.freeze({
  BREAKPOINT_DP: 600, // compact / medium 分界
  HYSTERESIS_DP: 16, // 8dp 抖动 × 2
  DEBOUNCE_MS: 350, // 折叠动画 300ms + 一帧沉降
  MAX_WAIT_MS: 700, // 连续触发兜底：2 个防抖窗口
});

const STATES = ['folded', 'expanded'];

function validState(s, fallback = 'folded') {
  return STATES.includes(s) ? s : fallback;
}

// 单次判定：当前状态 + 宽度 → 下一个状态。两套断点由 current 决定用哪一套。
export function nextFoldLayout(widthDp, current = 'folded', {
  breakpointDp = FOLD.BREAKPOINT_DP,
  hysteresisDp = FOLD.HYSTERESIS_DP,
} = {}) {
  const w = Math.round(Number(widthDp));
  if (!Number.isFinite(w) || w <= 0) return validState(current);
  const half = hysteresisDp / 2;
  if (validState(current) === 'expanded') {
    // 展开态用低断点：掉到 592 才回折叠
    return w <= breakpointDp - half ? 'folded' : 'expanded';
  }
  // 折叠态用高断点：到 608 才展开
  return w >= breakpointDp + half ? 'expanded' : 'folded';
}

export function createFoldableLayout({
  initialState = 'folded',
  breakpointDp = FOLD.BREAKPOINT_DP,
  hysteresisDp = FOLD.HYSTERESIS_DP,
  debounceMs = FOLD.DEBOUNCE_MS,
  maxWaitMs = FOLD.MAX_WAIT_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const h = setTimeout(fn, ms);
    if (h && typeof h.unref === 'function') h.unref();
    return h;
  },
  clearTimer = (h) => clearTimeout(h),
  onChange = null,
} = {}) {
  if (!(debounceMs >= 0) || !(maxWaitMs >= debounceMs)) {
    throw new Error('bad debounce/maxWait');
  }
  let state = validState(initialState);
  let appliedWidth = null;
  let pendingWidth = null;
  let firstAt = null;
  let lastAt = null;
  let lastSeenAt = -Infinity;
  let timer = null;
  let attached = false;
  let switches = 0; // 真正换布局的次数
  let commits = 0; // 防抖到点提交的次数（同状态也算）
  const transitions = [];

  const dueAt = () => (pendingWidth == null
    ? Infinity
    : Math.min(lastAt + debounceMs, firstAt + maxWaitMs));

  function clearPendingTimer() {
    if (timer != null) { clearTimer(timer); timer = null; }
  }

  // 时间到了才提交的本地实现，定时器和外部帧循环都走它
  function settle(at) {
    const t = Number(at);
    if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' };
    if (pendingWidth == null) return { ok: true, settled: false, state, width: appliedWidth };
    if (t < lastSeenAt) return { ok: false, reason: 'stale' };
    lastSeenAt = t;
    if (t < dueAt()) return { ok: true, settled: false, dueAt: dueAt() };
    return { ok: true, settled: true, ...apply(pendingWidth, t, 'settle') };
  }

  function schedule() {
    clearPendingTimer();
    if (pendingWidth == null) return;
    const delay = Math.max(0, dueAt() - now());
    timer = setTimer(() => { timer = null; settle(now()); }, delay);
  }

  // 提交一次已防抖的宽度；只有状态变了才算一次布局切换、才通知上层
  function apply(widthDp, at, trigger) {
    const next = nextFoldLayout(widthDp, state, { breakpointDp, hysteresisDp });
    const changed = next !== state;
    state = next;
    if (changed) {
      switches++;
      onChange?.({ state, width: Math.round(widthDp), at, trigger });
    }
    commits++;
    appliedWidth = Math.round(widthDp);
    transitions.push({ at, width: appliedWidth, state, changed, trigger });
    clearPendingTimer();
    pendingWidth = null;
    firstAt = null;
    lastAt = null;
    return { state, width: appliedWidth, changed, at, trigger };
  }

  // 启动时只确定初态，启动前的“切布局”不算一次切换，也不通知
  function applyInitial(widthDp, at) {
    state = nextFoldLayout(widthDp, state, { breakpointDp, hysteresisDp });
    commits++;
    appliedWidth = Math.round(widthDp);
    transitions.push({ at, width: appliedWidth, state, changed: false, trigger: 'attach' });
  }

  function accept(widthDp, at) {
    const w = Number(widthDp);
    const t = Number(at);
    if (!Number.isFinite(w) || w <= 0) return { ok: false, reason: 'bad_width' };
    if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' };
    if (t < lastSeenAt) return { ok: false, reason: 'stale' }; // 乱序回调直接丢，保证重放一致
    lastSeenAt = t;
    return { ok: true, width: Math.round(w), at: t };
  }

  const api = {
    // 监听时机：启动时首帧前同步量一次，状态立刻定下来，避免首帧先按外屏宽渲染
    attach(readSize, at = now()) {
      if (attached) return { ok: false, reason: 'already_attached', state };
      const c = accept(readSize, at);
      if (!c.ok) return c;
      attached = true;
      applyInitial(c.width, c.at);
      return { ok: true, state, changed: false, detached: false };
    },

    // 系统尺寸回调入口：只记录，不重排；连续触发不断重置计时
    onSize(widthDp, at = now()) {
      if (!attached) return { ok: false, reason: 'not_attached' };
      const c = accept(widthDp, at);
      if (!c.ok) return c;
      pendingWidth = c.width;
      if (firstAt == null) firstAt = c.at;
      lastAt = c.at;
      schedule();
      return { ok: true, pending: pendingWidth, dueAt: dueAt() };
    },

    // 防抖到点（定时器/帧循环调用）：时间到了才提交
    settle,

    // 回到前台：后台期间可能已经折叠/展开，且回调丢了，立即补量并提交
    onResume(readSize, at = now()) {
      if (!attached) return { ok: false, reason: 'not_attached' };
      const c = accept(readSize, at);
      if (!c.ok) return c;
      return { ok: true, ...apply(c.width, c.at, 'resume') };
    },

    get state() { return state; },
    get attached() { return attached; },
    get width() { return appliedWidth; },
    get switches() { return switches; },
    get commits() { return commits; },
    get pendingWidth() { return pendingWidth; },
    get dueAt() { return pendingWidth == null ? Infinity : dueAt(); },
    get transitions() { return transitions.map((t) => ({ ...t })); },

    destroy() { clearPendingTimer(); attached = false; pendingWidth = null; firstAt = lastAt = null; },
  };
  return api;
}
