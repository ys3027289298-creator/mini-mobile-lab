
// 安全区：内边距计算、横竖屏切换、遮挡判定
export function insets(env, orientation = 'portrait') {
  const base = { top: env.top ?? 0, right: env.right ?? 0, bottom: env.bottom ?? 0, left: env.left ?? 0 };
  // 横屏时顶部与侧边的安全区含义会互换
  if (orientation === 'landscape') {
    return { top: Math.max(base.top, base.left), right: base.bottom, bottom: base.right, left: Math.max(base.left, base.top) };
  }
  return base;
}

// 可用区域：宽高各减去两侧安全区
export function usable(view, inset) {
  return {
    width: Math.max(0, view.width - inset.left - inset.right),
    height: Math.max(0, view.height - inset.top - inset.bottom),
  };
}

// 元素是否落在安全区内：完全在里面才算，压线也算越界
export function withinSafe(rect, inset, view) {
  return rect.x >= inset.left && rect.y >= inset.top
    && rect.x + rect.width <= view.width - inset.right
    && rect.y + rect.height <= view.height - inset.bottom;
}

// 动画期间安全区会变，要防抖，否则横竖屏切换时元素会跳
export function createDebounce({ waitMs = 100, now = () => Date.now() } = {}) {
  let last = -Infinity, pending = null;
  return {
    push(v) {
      const t = now();
      if (t - last >= waitMs) { last = t; pending = v; return { applied: true, value: v }; }
      pending = v;
      return { applied: false };
    },
    flush() { const v = pending; pending = null; return v; },
  };
}

// ============================================================================
// 横屏视频被刘海切掉字幕的完整安全区方案：
// 方向换算、变化重读与动画时长防抖、异形屏按形状判定、键盘避让合并、
// 点击失效带守卫、两种避让做法的面积/成本对照，以及可重放的确定性流水线。
// 除可注入时钟的防抖器外全部是纯计算，不碰 DOM 与平台 API；
// 平台侧只负责把系统上报的安全区数值喂进来。
// ============================================================================

// ---- 结论一：安全区的方向换算 ----

// 转屏动画的标准时长：iOS 界面旋转动画约 0.3s，Android 旋转动画同量级。
// 防抖窗口由它定出（见 rotationDebounceWaitMs），短了漏掉最后一帧，
// 长了动画结束后用户还看着旧布局。
export const ROTATION_ANIMATION_MS = 300;

// 旋转方向以「竖屏规范坐标系」为基准描述：
// notch-left：竖屏顶部（刘海）转到横屏左侧，即本题横屏左边被切的情形；
// notch-right：反方向，刘海转到横屏右侧。
export const ROTATION_DIRECTION = Object.freeze({
  NOTCH_LEFT: 'notch-left',
  NOTCH_RIGHT: 'notch-right',
});

// 安全区四边归一：缺字段补 0，非有限值按 0，负值夹到 0（安全区厚度不可能为负）。
export function normalizeInsets(input = {}) {
  const pick = (k) => {
    const v = Number(input?.[k]);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  return { top: pick('top'), right: pick('right'), bottom: pick('bottom'), left: pick('left') };
}

// 方向换算的式子：横屏时左右的安全区等于竖屏时的上下，不能只读一个方向的值。
// 入参是竖屏规范坐标系读到的 { top: 刘海, bottom: Home 指示条, left, right }，
// 出参是当前横屏界面坐标系的四边内边距。
// notch-left（竖屏顶边 → 横屏左边，本题场景）：
//   landscape.left   = portrait.top     刘海在哪侧，哪侧就让出同样厚度
//   landscape.right  = portrait.bottom
//   landscape.top    = portrait.right
//   landscape.bottom = portrait.left
// notch-right 按反方向旋转 90° 对应互换。
export function rotateInsets(portraitInsets, orientation = 'portrait', { direction = ROTATION_DIRECTION.NOTCH_LEFT } = {}) {
  const p = normalizeInsets(portraitInsets);
  if (orientation !== 'landscape') return p;
  if (direction === ROTATION_DIRECTION.NOTCH_RIGHT) {
    return { top: p.left, right: p.top, bottom: p.right, left: p.bottom };
  }
  return { top: p.right, right: p.bottom, bottom: p.left, left: p.top };
}

// ---- 结论三：异形屏按设备实际形状判定，不按安全区数值反推 ----

export const SCREEN_SHAPE = Object.freeze({
  REGULAR: 'regular',               // 普通矩形屏：无刘海/开孔，含老设备
  NOTCH: 'notch',                   // 刘海屏
  PUNCH_HOLE: 'punch-hole',         // 挖孔屏
  DYNAMIC_ISLAND: 'dynamic-island', // 灵动岛
  CURVED: 'curved',                 // 曲面屏（边缘弯曲，未必有开孔）
  UNKNOWN: 'unknown',               // 档案不足：不臆断形状，避让仍按实测 insets
});

// 机型表只用来认「形状」，绝不从机型编造安全区厚度；厚度每次都以系统上报为准。
const MODEL_SHAPE_TABLE = [
  { pattern: /^iPhone10,[36]$/i, shape: SCREEN_SHAPE.NOTCH },        // iPhone X
  { pattern: /^iPhone11,[2468]$/i, shape: SCREEN_SHAPE.NOTCH },     // XS / XS Max / XR
  { pattern: /^iPhone12,[135]$/i, shape: SCREEN_SHAPE.NOTCH },      // iPhone 11 / 11 Pro / 11 Pro Max
  { pattern: /^iPhone12,8$/i, shape: SCREEN_SHAPE.REGULAR },        // iPhone SE（第二代，Home 键）
  { pattern: /^iPhone13,[1234]$/i, shape: SCREEN_SHAPE.NOTCH },     // iPhone 12 系列
  { pattern: /^iPhone14,[2345]$/i, shape: SCREEN_SHAPE.NOTCH },     // iPhone 13 系列
  { pattern: /^iPhone14,6$/i, shape: SCREEN_SHAPE.REGULAR },        // iPhone SE（第三代）
  { pattern: /^iPhone15,[34]$/i, shape: SCREEN_SHAPE.DYNAMIC_ISLAND }, // iPhone 14 Pro 系列
];

// 设备形状优先取平台/档案的显式信息（Android DisplayCutout、iOS 机型档案等），
// 没有显式信息才查机型表，都查不到返回 unknown 而不是猜成刘海机。
export function classifyScreenShape(device = {}) {
  if (typeof device?.screenShape === 'string' && Object.values(SCREEN_SHAPE).includes(device.screenShape)) {
    return device.screenShape;
  }
  const cutoutType = device?.cutout?.type ?? device?.cutoutKind;
  if (cutoutType) {
    const t = String(cutoutType).toLowerCase();
    if (t.includes('dynamic') || t === 'island') return SCREEN_SHAPE.DYNAMIC_ISLAND;
    if (t.includes('hole') || t.includes('punch')) return SCREEN_SHAPE.PUNCH_HOLE;
    if (t.includes('notch') || t.includes('waterdrop') || t.includes('drop')) return SCREEN_SHAPE.NOTCH;
    if (t === 'none' || t === 'regular') return SCREEN_SHAPE.REGULAR;
  }
  if (device?.dynamicIsland === true || device?.hasDynamicIsland === true) return SCREEN_SHAPE.DYNAMIC_ISLAND;
  if (device?.hasNotch === true || device?.notch === true) return SCREEN_SHAPE.NOTCH;
  if (device?.hasNotch === false || device?.notch === false) return SCREEN_SHAPE.REGULAR;
  const model = String(device?.model ?? device?.modelId ?? '');
  for (const row of MODEL_SHAPE_TABLE) {
    if (row.pattern.test(model)) return row.shape;
  }
  return SCREEN_SHAPE.UNKNOWN;
}

export function isCutoutDevice(deviceOrShape) {
  const shape = typeof deviceOrShape === 'string' ? deviceOrShape : classifyScreenShape(deviceOrShape);
  return shape === SCREEN_SHAPE.NOTCH
    || shape === SCREEN_SHAPE.PUNCH_HOLE
    || shape === SCREEN_SHAPE.DYNAMIC_ISLAND;
}

// 旧判法，仅留作对照，不要用于异形判定：把「任一安全区大于 0」当成刘海机。
// 老设备的状态栏/导航栏 inset 也会大于 0，于是被误加刘海边距；
// 安全区为 0 只说明这里不需要避让，不说明屏幕规整；inset > 0 也只说明有系统栏
// 要避让，不说明有硬件切孔。形状归 classifyScreenShape，避让量归实测 insets。
export function hasPositiveInset(inset = {}) {
  return Object.values(normalizeInsets(inset)).some((v) => v > 0);
}

// ---- 键盘：底部避让对象是键盘，与刘海/Home 条同时存在时取较大值 ----

export function combineBottomInset(safeBottom, keyboardHeight) {
  const safe = Number.isFinite(Number(safeBottom)) && Number(safeBottom) > 0 ? Number(safeBottom) : 0;
  const kb = Number.isFinite(Number(keyboardHeight)) && Number(keyboardHeight) > 0 ? Number(keyboardHeight) : 0;
  return Math.max(safe, kb);
}

export function withKeyboardInset(inset, keyboardHeight) {
  const m = normalizeInsets(inset);
  return { ...m, bottom: combineBottomInset(m.bottom, keyboardHeight) };
}

// ---- 统一入口：方向换算 + 形状判定 + 键盘合并，一次算出最终边距与可用尺寸 ----

export function resolveMargins(input = {}) {
  const orientation = input.orientation ?? 'portrait';
  const direction = input.direction ?? ROTATION_DIRECTION.NOTCH_LEFT;
  const device = input.device ?? {};
  const shape = classifyScreenShape(device);
  const rotated = rotateInsets(input.insets ?? {}, orientation, { direction });
  const margins = withKeyboardInset(rotated, input.keyboardHeight ?? 0);
  const view = input.view ?? { width: 0, height: 0 };
  const size = usable(view, margins);
  return {
    shape,
    cutout: isCutoutDevice(shape),
    margins,
    usableWidth: size.width,
    usableHeight: size.height,
    usableArea: size.width * size.height,
  };
}

export function usableArea(view, inset) {
  const u = usable(view ?? { width: 0, height: 0 }, normalizeInsets(inset));
  return u.width * u.height;
}

// ---- 点击失效反例：系统接管的切孔带里点按没有响应，可交互元素必须留在安全区内 ----

export function pointInSafe(point, inset, view) {
  const m = normalizeInsets(inset);
  const x = Number(point?.x);
  const y = Number(point?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const w = Math.max(0, Number(view?.width) || 0);
  const h = Math.max(0, Number(view?.height) || 0);
  return x >= m.left && y >= m.top && x <= w - m.right && y <= h - m.bottom;
}

export const isTapInSafe = pointInSafe;

// 把关键元素矩形夹进安全框：超出的宽高先缩到安全框内，再平移进框，
// 保证字幕/按钮不落在刘海带；返回的矩形可用 withinSafe 复核。
export function constrainRectToSafe(rect, inset, view) {
  const m = normalizeInsets(inset);
  const W = Math.max(0, Number(view?.width) || 0);
  const H = Math.max(0, Number(view?.height) || 0);
  const safeX = m.left;
  const safeY = m.top;
  const safeW = Math.max(0, W - m.left - m.right);
  const safeH = Math.max(0, H - m.top - m.bottom);
  const width = Math.min(Math.max(0, Number(rect?.width) || 0), safeW);
  const height = Math.min(Math.max(0, Number(rect?.height) || 0), safeH);
  const rx = Number(rect?.x) || 0;
  const ry = Number(rect?.y) || 0;
  const x = Math.min(Math.max(rx, safeX), safeX + safeW - width);
  const y = Math.min(Math.max(ry, safeY), safeY + safeH - height);
  return { x, y, width, height };
}

// ---- 两种做法对照：整块内容缩进安全区，或只给关键元素加边距 ----

export const AVOIDANCE_STRATEGY = Object.freeze({
  INDENT_ALL: 'indent-all',        // 整块内容缩进：一致但浪费安全区外面积
  KEY_ELEMENTS: 'key-elements',   // 只给关键元素加边距：省面积但要逐个处理
});

// 各算一次可用面积与实现成本。cost 是需要接安全区边距的收口点数：
// 整块缩进只有 1 个容器；关键元素策略的成本随关键元素个数增长。
export function strategyMetrics(view, inset, { keyElements = [] } = {}) {
  const m = normalizeInsets(inset);
  const W = Math.max(0, Number(view?.width) || 0);
  const H = Math.max(0, Number(view?.height) || 0);
  const safeW = Math.max(0, W - m.left - m.right);
  const safeH = Math.max(0, H - m.top - m.bottom);
  const fullArea = W * H;
  const safeArea = safeW * safeH;
  const sites = Array.isArray(keyElements) ? keyElements.length : Math.max(0, Number(keyElements) || 0);
  return {
    [AVOIDANCE_STRATEGY.INDENT_ALL]: {
      id: AVOIDANCE_STRATEGY.INDENT_ALL,
      availableArea: safeArea,
      areaRatio: fullArea > 0 ? safeArea / fullArea : 0,
      marginSites: 1,
      cost: 1,
      consistency: 5,
    },
    [AVOIDANCE_STRATEGY.KEY_ELEMENTS]: {
      id: AVOIDANCE_STRATEGY.KEY_ELEMENTS,
      availableArea: fullArea,
      safeProtectedArea: safeArea,
      areaRatio: fullArea > 0 ? 1 : 0,
      marginSites: sites,
      cost: sites + 1,
      consistency: 2,
    },
  };
}

// 按面积与成本两项打分排序：面积用占整屏比例，成本用相对最高成本的节省分
// （成本越低分越高），权重可调；平分按 id 字典序，保证同输入排序稳定。
export function compareAvoidanceStrategies(view, inset, options = {}) {
  const keyElements = options.keyElements ?? [];
  const metrics = strategyMetrics(view, inset, { keyElements });
  const weights = { area: 0.6, cost: 0.4, ...(options.weights ?? {}) };
  const maxCost = Math.max(...Object.values(metrics).map((s) => s.cost), 1);
  const ranked = Object.values(metrics)
    .map((s) => ({
      ...s,
      score: weights.area * s.areaRatio + weights.cost * (1 - s.cost / maxCost),
    }))
    .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { metrics, ranked };
}

// 按内容重要性定取舍：视频/媒体面可以全出血，只有字幕、控件等少量关键元素
// 需要收进安全区 → key-elements；表单/文档整页都是关键内容、元素多 →
// indent-all（一个容器统一收口，一致且成本低）。keyElementBudget 是逐元素
// 加边距仍划算的关键元素上限。
export function chooseAvoidanceStrategy(input = {}) {
  const view = input.view ?? { width: 0, height: 0 };
  const inset = input.insets ?? {};
  const keyElements = input.keyElements ?? ['subtitle', 'controls'];
  const contentImportance = input.contentImportance ?? 'video';
  const budget = input.keyElementBudget ?? 4;
  const comparison = compareAvoidanceStrategies(view, inset, {
    keyElements,
    weights: input.weights,
  });
  const keySites = comparison.metrics[AVOIDANCE_STRATEGY.KEY_ELEMENTS].marginSites;
  let recommended;
  let reason;
  if (contentImportance === 'form' || contentImportance === 'document' || contentImportance === 'uniform') {
    recommended = AVOIDANCE_STRATEGY.INDENT_ALL;
    reason = `整页内容都重要，${keySites} 个元素逐个加边距既碎又容易漏；单容器缩进一次收口，视觉一致，成本只有 1 个布局点`;
  } else if (keySites > budget) {
    recommended = AVOIDANCE_STRATEGY.INDENT_ALL;
    reason = `关键元素 ${keySites} 个超过逐个处理预算 ${budget}，边距接线与回归成本反超整块缩进，改为统一缩进`;
  } else {
    recommended = AVOIDANCE_STRATEGY.KEY_ELEMENTS;
    reason = `视频主体可以出血到安全区外，只有 ${keySites} 个关键元素（字幕、控制条）收进安全区，可用面积损失最小`;
  }
  return { ...comparison, recommended, reason, contentImportance, keyElementBudget: budget };
}

// ---- 三个结论的量化验收：与参考值误差不超过两成；期望值为 0 时要求精确为 0 ----

export function withinTolerance(actual, expected, ratio = 0.2) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || !(ratio >= 0)) return false;
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) <= Math.abs(expected) * ratio;
}

// ---- 结论二：重新读取的时机；防抖窗口由转屏动画时长定出 ----

export function rotationDebounceWaitMs({ animationMs = ROTATION_ANIMATION_MS } = {}) {
  const ms = Number(animationMs);
  return Number.isFinite(ms) && ms > 0 ? ms : ROTATION_ANIMATION_MS;
}

// 转屏 burst 的纯状态机：窗口从该 burst 第一帧开始，长度 waitMs；
// 窗口内每帧只刷新 latest（中间态不落布局，避免动画期间连续重排闪烁）；
// 帧时间到达窗口结束点时，用最后一帧结算一次——最后一帧不会漏。
export function createBurstState() {
  return { openSince: null, windowEnd: null, latest: null, lastApplied: null, applications: [] };
}

export function stepBurst(state, event, { waitMs = ROTATION_ANIMATION_MS } = {}) {
  const t = Number(event?.t);
  if (!Number.isFinite(t)) throw new TypeError('stepBurst: event.t 必须是有限时间戳');
  const s = { ...state, applications: state.applications.slice() };
  if (s.openSince === null) {
    s.openSince = t;
    s.windowEnd = t + waitMs;
  }
  s.latest = event?.value ?? null;
  let settled = null;
  if (t >= s.windowEnd) {
    settled = { at: s.windowEnd, value: s.latest };
    s.applications.push(settled);
    s.lastApplied = s.latest;
    s.openSince = null;
    s.windowEnd = null;
  }
  return { state: s, settled };
}

export function settleBurst(state) {
  if (state.openSince === null) return { state, settled: null };
  const settled = { at: state.windowEnd, value: state.latest };
  const s = {
    ...state,
    openSince: null,
    windowEnd: null,
    lastApplied: state.latest,
    applications: state.applications.concat(settled),
  };
  return { state: s, settled };
}

// 可注入时钟的转屏防抖器：真实接入时，系统安全区变化回调里重新读取最新值并
// push；宿主用动画结束回调 / 定时器 / 帧循环驱动 tick 到窗口结束。
// 测试注入假时钟，不依赖真实延时。
export function createRotationDebouncer({ animationMs = ROTATION_ANIMATION_MS, now = () => Date.now() } = {}) {
  const waitMs = rotationDebounceWaitMs({ animationMs });
  let state = createBurstState();
  return {
    waitMs,
    push(value, t = now()) {
      const r = stepBurst(state, { t, value }, { waitMs });
      state = r.state;
      if (r.settled) return { applied: true, at: r.settled.at, value: r.settled.value };
      return { applied: false, windowEnd: state.windowEnd };
    },
    tick(t = now()) {
      if (state.openSince !== null && t >= state.windowEnd) {
        const r = settleBurst(state);
        state = r.state;
        return { applied: true, at: r.settled.at, value: r.settled.value };
      }
      return { applied: false };
    },
    flush() {
      const r = settleBurst(state);
      state = r.state;
      return r.settled
        ? { applied: true, at: r.settled.at, value: r.settled.value }
        : { applied: false };
    },
    getState() {
      return state;
    },
  };
}

// 确定性重放：把一次转屏期间系统连续上报的安全区序列原样重放，
// 每个结算帧经 resolveMargins 算出边距。全程无随机、无真实时钟，
// 同一串事件重放两次必须得到 deepEqual 的结果（题目硬性验收）。
// 事件字段：{ t, insets, orientation?, direction?, keyboardHeight?, device? }；
// options 提供 view/device/默认 orientation/direction/animationMs，事件字段覆盖。
// 进入全屏导致状态栏隐藏的那次变化，作为序列里的下一个 burst 照常被重新读取结算。
export function replayRotation(events = [], options = {}) {
  const waitMs = rotationDebounceWaitMs({
    animationMs: options.animationMs ?? ROTATION_ANIMATION_MS,
  });
  const base = {
    view: options.view ?? { width: 0, height: 0 },
    device: options.device ?? {},
    orientation: options.orientation ?? 'landscape',
    direction: options.direction ?? ROTATION_DIRECTION.NOTCH_LEFT,
    keyboardHeight: options.keyboardHeight ?? 0,
  };
  let state = createBurstState();
  const applications = [];
  const marginsOf = (ev) => resolveMargins({ ...base, ...ev });
  for (const ev of events ?? []) {
    const r = stepBurst(state, { t: ev.t, value: ev }, { waitMs });
    state = r.state;
    if (r.settled) applications.push({ at: r.settled.at, margins: marginsOf(r.settled.value) });
  }
  // 日志在窗口结束前截断时，按预定窗口终点结算最后一帧，保证重放结果完整。
  if (state.openSince !== null) {
    const r = settleBurst(state);
    state = r.state;
    if (r.settled) applications.push({ at: r.settled.at, margins: marginsOf(r.settled.value) });
  }
  const finalMargins = applications.length
    ? applications[applications.length - 1].margins
    : resolveMargins(base);
  return { waitMs, applications, finalMargins };
}
