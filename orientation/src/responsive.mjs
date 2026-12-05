// 响应式列表列数：按容器宽度算、双阈值滞回、尺寸与方向双事件监听、页面外状态
//
// 三个结论（推导与容差见 README）：
// 1. 监听维度：同时监听尺寸变化与方向变化，但判定量只取「容器的实际宽度」，
//    列数 = max(1, floor(容器宽度 / 单列最小宽度))。只看方向会在分屏/自由窗口
//    里漏事件——窗口尺寸变了、方向没变，orientationchange 根本不触发。
// 2. 断点滞回：两列→三列与三列→两列用不同阈值，两者之差 = 常见拖拽速度 ×
//    一次沉降间隔（400 px/s × 100 ms = 40 px），单侧各让 20 px。
// 3. 状态存放：筛选条件必须活在页面组件之外才能扛住转屏重建；是否需要跨会话
//    保留决定落点——不跨会话放 sessionStorage（本模块默认 session 作用域），
//    需要跨会话才提升到 localStorage。内存态扛不住 WebView 重载，不作为默认。
//
// 所有判定都是纯函数；事件驱动部分只接受显式时间戳，同一串尺寸变化重放两次
// 结果逐字段一致（见 replaySizeSequence）。

// ---------------------------------------------------------------------------
// 三个结论对应的常数
// ---------------------------------------------------------------------------

// 单列最小宽度：卡片/列表项保持可读的最小宽度。Material 自适应栅格的小图块
// 基线是 280dp，正文卡片再窄就会开始折行拥挤。±20% 带 [224, 336]。
export const MIN_COLUMN_WIDTH_PX = 280;

// 常见拖拽速度：桌面拖窗口、平板拖分屏分隔条，实测多在 250–600 px/s，
// 取中位 400 px/s。±20% 带 [320, 480]。
export const TYPICAL_DRAG_SPEED_PX_PER_S = 400;

// 一次沉降间隔：尺寸回调合并/用户停顿的时间粒度，100 ms（约 6 帧）。
// 拖拽到边界时，指针在停顿里的游走幅度约为 速度 × 间隔 = 40 px。
export const SETTLE_INTERVAL_MS = 100;

// 双阈值之差：从「少一列」进入「多一列」要越过 基准 + 20px，
// 从「多一列」退回「少一列」要跌破 基准 − 20px，差值 40px。
export const HYSTERESIS_PX = Math.round(
  (TYPICAL_DRAG_SPEED_PX_PER_S * SETTLE_INTERVAL_MS) / 1000,
);

// 连续触发时的兜底窗口：拖拽一直不停也不能永远不重排，最多等 2 个沉降间隔。
export const MAX_WAIT_MS = SETTLE_INTERVAL_MS * 2;

export const GRID_DEFAULTS = Object.freeze({
  minColumnWidthPx: MIN_COLUMN_WIDTH_PX,
  hysteresisPx: HYSTERESIS_PX,
  settleMs: SETTLE_INTERVAL_MS,
  maxWaitMs: MAX_WAIT_MS,
});

// 尺寸监听要挂的事件：resize（分屏/自由窗口/折叠屏展开）、orientationchange
// （转屏本身）、visibilitychange（后台期间可能已经改过尺寸，回前台补一次）。
export const SIZE_EVENT_TYPES = Object.freeze(['resize', 'orientationchange', 'visibilitychange']);

// ---------------------------------------------------------------------------
// 列数与断点
// ---------------------------------------------------------------------------

// 题面公式：列数 = 容器宽度 / 单列最小宽度的整数部分。至少 1 列。
export function columnsForWidth(width, { minColumnWidthPx = MIN_COLUMN_WIDTH_PX } = {}) {
  if (!(minColumnWidthPx > 0)) throw new Error('bad minColumnWidthPx');
  const w = Number(width);
  if (!Number.isFinite(w) || w <= 0) return 1;
  return Math.max(1, Math.floor(w / minColumnWidthPx));
}

// 第 n 列的进入/退出阈值（n >= 2）：进入要宽一点（≥ enterAt），退出要窄一点
// （< exitBelow），中间 [exitBelow, enterAt) 是两态都稳定的滞回带。
export function columnThresholds(n, {
  minColumnWidthPx = MIN_COLUMN_WIDTH_PX,
  hysteresisPx = HYSTERESIS_PX,
} = {}) {
  const base = n * minColumnWidthPx;
  const half = hysteresisPx / 2;
  return { base, enterAt: base + half, exitBelow: base - half };
}

// 带滞回的下一次列数：
//   up   = floor((width − H/2) / min)  —— 变宽后能升到的最高列数
//   down = floor((width + H/2) / min)  —— 变窄后能降到的最低列数
// 当前列数低于 up 才增加（三列要到 ≥ 860），高于 down 才减少（三列跌到 < 820）。
// 用「经度区间」而不是逐条断点遍历：一次转屏从 1 列到 5 列也是一步到位，
// 不会在中间的 2、3、4 列上各停一帧。
export function nextColumnCount(width, current = 1, {
  minColumnWidthPx = MIN_COLUMN_WIDTH_PX,
  hysteresisPx = HYSTERESIS_PX,
} = {}) {
  if (!(minColumnWidthPx > 0)) throw new Error('bad minColumnWidthPx');
  if (!(hysteresisPx >= 0)) throw new Error('bad hysteresisPx');
  const w = Number(width);
  const cur = Math.max(1, Math.floor(Number(current) || 1));
  if (!Number.isFinite(w) || w <= 0) {
    return { count: cur, natural: cur, up: cur, down: cur, changed: false, width: 0 };
  }
  const half = hysteresisPx / 2;
  const natural = columnsForWidth(w, { minColumnWidthPx });
  const up = Math.max(1, Math.floor((w - half) / minColumnWidthPx));
  const down = Math.max(1, Math.floor((w + half) / minColumnWidthPx));
  let count = cur;
  if (cur < up) count = up;
  else if (cur > down) count = down;
  return {
    count,
    natural,
    up,
    down,
    width: w,
    changed: count !== cur,
    direction: count > cur ? 'up' : count < cur ? 'down' : 'none',
  };
}

// ---------------------------------------------------------------------------
// 监听：容器的实际宽度，而不是方向或窗口宽度
// ---------------------------------------------------------------------------

// 量容器宽度：优先 getBoundingClientRect（内容盒，横屏/分屏都对），
// 其次 clientWidth。不能回退到 window.innerWidth——分屏时窗口宽度不是容器宽度。
export function readContainerWidth(container) {
  if (container && typeof container.getBoundingClientRect === 'function') {
    const r = container.getBoundingClientRect();
    if (Number.isFinite(r?.width) && r.width > 0) return r.width;
  }
  if (container && Number.isFinite(container.clientWidth) && container.clientWidth > 0) {
    return container.clientWidth;
  }
  return 0;
}

// 挂事件：resize 与 orientationchange 都要挂。返回解绑函数；source 为空返回 null。
// 测试用假 source 验证两个事件都注册了（只挂方向事件是分屏漏判的根因）。
export function attachSizeListeners(source, onEvent, { types = SIZE_EVENT_TYPES } = {}) {
  if (!source || typeof source.addEventListener !== 'function') return null;
  const bound = types.map((type) => {
    const fn = (e) => onEvent({ type, event: e });
    source.addEventListener(type, fn);
    return [type, fn];
  });
  return function detach() {
    if (typeof source.removeEventListener !== 'function') return;
    for (const [type, fn] of bound) source.removeEventListener(type, fn);
  };
}

// ---------------------------------------------------------------------------
// 有状态布局：初始同步量一次，之后尺寸事件走防抖/兜底，再按滞回定列数
// ---------------------------------------------------------------------------

export function createResponsiveColumns({
  minColumnWidthPx = MIN_COLUMN_WIDTH_PX,
  hysteresisPx = HYSTERESIS_PX,
  settleMs = SETTLE_INTERVAL_MS,
  maxWaitMs = MAX_WAIT_MS,
  readWidth = null,
  now = () => Date.now(),
  onChange = null,
} = {}) {
  if (!(minColumnWidthPx > 0)) throw new Error('bad minColumnWidthPx');
  if (!(hysteresisPx >= 0)) throw new Error('bad hysteresisPx');
  if (!(settleMs >= 0) || !(maxWaitMs >= settleMs)) throw new Error('bad settle/maxWait');

  let count = 0;
  let appliedWidth = 0;
  let attached = false;
  let pending = null; // { width, firstAt, lastAt }
  let lastSeenAt = -Infinity;
  const transitions = [];
  const options = { minColumnWidthPx, hysteresisPx };

  const dueAt = () => (pending == null
    ? Infinity
    : Math.min(pending.lastAt + settleMs, pending.firstAt + maxWaitMs));

  function apply(width, at, trigger) {
    const before = count;
    const next = nextColumnCount(width, count || 1, options);
    count = next.count;
    appliedWidth = Math.round(width);
    const changed = count !== before && before > 0;
    if (changed && typeof onChange === 'function') {
      onChange({ count, previous: before, width: appliedWidth, at, trigger });
    }
    transitions.push({
      at, width: appliedWidth, count, previous: before, changed, trigger,
      natural: next.natural, up: next.up, down: next.down,
    });
    pending = null;
    return { count, previous: before, width: appliedWidth, changed, at, trigger, natural: next.natural };
  }

  // 启动时首帧前同步量一次：先有列数再渲染，避免首帧按旧列数画完再跳
  function attach(width = null, at = now()) {
    if (attached) return { ok: false, reason: 'already_attached', count };
    const t = Number(at);
    if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' };
    const w = Number(width ?? (readWidth ? readWidth() : 0));
    if (!(w > 0)) return { ok: false, reason: 'bad_width' };
    attached = true;
    lastSeenAt = t;
    count = columnsForWidth(w, options); // 首帧没有「上一列数」，直接按公式定
    appliedWidth = Math.round(w);
    transitions.push({
      at: t, width: appliedWidth, count, previous: 0, changed: false, trigger: 'attach',
      natural: count, up: count, down: count,
    });
    pending = null;
    return { ok: true, count, width: appliedWidth, at: t };
  }

  // 尺寸/方向事件：宽度在事件到达时现量（容器可能刚变），不缓存上次的宽度。
  // 传了 width 就用传入值（便于重放），没传就调 readWidth。
  function observe(event = {}) {
    if (!attached) return { ok: false, reason: 'not_attached' };
    const t = Number(event.at ?? now());
    if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' };
    if (t < lastSeenAt) return { ok: false, reason: 'stale' }; // 乱序回调直接丢
    lastSeenAt = t;
    const w = Number(event.width ?? (readWidth ? readWidth() : 0));
    if (!(w > 0)) return { ok: false, reason: 'bad_width' };
    if (pending == null) pending = { width: w, firstAt: t, lastAt: t };
    else { pending.width = w; pending.lastAt = t; }
    // observe 只登记，不提交；无论 settleMs 是否为 0，都由随后的 flush 落地。
    return { ok: true, width: Math.round(w), type: event.type ?? null, dueAt: dueAt(), settled: false };
  }

  // 外部时钟/帧循环推进；未到 dueAt 返回未提交，到了才按滞回换列数
  function flush(at = now()) {
    if (!attached) return { ok: false, reason: 'not_attached' };
    const t = Number(at);
    if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' };
    if (t < lastSeenAt) return { ok: false, reason: 'stale' };
    lastSeenAt = t;
    if (pending == null) {
      return { ok: true, settled: false, count, width: appliedWidth, pendingWidth: null };
    }
    if (t < dueAt()) {
      return {
        ok: true, settled: false, count, width: appliedWidth,
        pendingWidth: Math.round(pending.width), dueAt: dueAt(),
      };
    }
    return { ok: true, settled: true, ...apply(pending.width, t, 'settle') };
  }

  function detach() {
    attached = false;
    pending = null;
    return { ok: true, count, width: appliedWidth };
  }

  return {
    attach,
    observe,
    flush,
    detach,
    get count() { return count; },
    get width() { return appliedWidth; },
    get attached() { return attached; },
    get pendingWidth() { return pending == null ? null : Math.round(pending.width); },
    get transitions() { return transitions.map((x) => ({ ...x })); },
    get state() {
      return { attached, count, width: appliedWidth, pendingWidth: pending == null ? null : Math.round(pending.width) };
    },
  };
}

// 纯函数重放：事件序列 = [{ at, width, type }]（type 只作记录，判定只看 width），
// 末尾补一次沉降，把最后一个 pending 也提交。同一串事件重放任意次结果相同。
export function replaySizeSequence(events, {
  minColumnWidthPx = MIN_COLUMN_WIDTH_PX,
  hysteresisPx = HYSTERESIS_PX,
  settleMs = SETTLE_INTERVAL_MS,
  maxWaitMs = MAX_WAIT_MS,
} = {}) {
  const layout = createResponsiveColumns({
    minColumnWidthPx, hysteresisPx, settleMs, maxWaitMs, now: () => 0,
  });
  const steps = [];
  let lastAt = 0;
  (events ?? []).forEach((e, index) => {
    const at = Number(e?.at);
    if (!Number.isFinite(at)) return;
    lastAt = Math.max(lastAt, at);
    if (index === 0) {
      const a = layout.attach(e.width, at);
      steps.push({ index, at, type: e.type ?? 'attach', width: Number(e.width) || 0, ...a });
      return;
    }
    const o = layout.observe({ at, width: e.width, type: e.type });
    const f = layout.flush(at);
    steps.push({ index, at, type: e.type ?? 'resize', width: Number(e.width) || 0, accepted: o.ok, ...f });
  });
  if (steps.length && layout.pendingWidth != null) {
    const f = layout.flush(lastAt + settleMs);
    steps.push({ index: steps.length, at: lastAt + settleMs, type: 'settle', ...f });
  }
  return {
    counts: steps.map((s) => s.count),
    finalCount: layout.count,
    finalWidth: layout.width,
    transitions: layout.transitions,
    steps,
  };
}

// ---------------------------------------------------------------------------
// 状态存放：筛选条件放在页面之外，作用域按「是否需要跨会话保留」定
// ---------------------------------------------------------------------------

export const FILTER_STORAGE_KEY = 'mm.list.filters.v1';
export const STORAGE_SCOPES = Object.freeze(['memory', 'session', 'local']);

// 需要跨冷启动保留 → localStorage；不需要 → sessionStorage（同一会话内页面
// 重建/转屏/WebView 页面重载都还在，冷启动清空）。内存态扛不住页面重载。
export function chooseStorageScope({ crossSession = false } = {}) {
  return crossSession ? 'local' : 'session';
}

// 递归按键排序的 JSON，同一份筛选条件序列化两次逐字节一致。
// undefined 按 null 处理，保证输出是合法 JSON（JSON.stringify 会直接丢键）。
export function stableStringify(value) {
  const norm = value === undefined ? null : value;
  if (norm === null || typeof norm !== 'object') return JSON.stringify(norm);
  if (Array.isArray(norm)) return `[${norm.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(norm).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(norm[k])}`).join(',')}}`;
}

// 内存 storage，接口与 Web Storage 一致；测试与无 DOM 环境使用
export function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    get size() { return map.size; },
  };
}

// 筛选条件仓库。它不属于某个页面组件：页面重建时重新 load 即可，转屏不丢。
export function createFilterStore({
  scope = chooseStorageScope(),
  storage = null,
  key = FILTER_STORAGE_KEY,
} = {}) {
  if (!STORAGE_SCOPES.includes(scope)) throw new Error('bad scope');
  // 非内存作用域必须显式给 storage（浏览器里传 sessionStorage/localStorage，
  // Node/测试里传 createMemoryStorage 模拟）。缺省时降级为内存并标记 degraded。
  const degraded = scope !== 'memory' && !storage;
  const backend = storage ?? createMemoryStorage();
  let revision = 0;

  function load() {
    const raw = backend.getItem(key);
    if (raw === null || raw === undefined) return { found: false, filters: null, revision };
    try {
      return { found: true, filters: JSON.parse(raw), revision };
    } catch {
      return { found: true, corrupt: true, filters: null, revision };
    }
  }

  function save(filters) {
    const payload = stableStringify(filters ?? {});
    backend.setItem(key, payload);
    revision += 1;
    return { ok: true, scope, key, bytes: payload.length, revision };
  }

  function update(patch) {
    const cur = load().filters ?? {};
    const next = { ...cur, ...(patch ?? {}) };
    return save(next);
  }

  return {
    scope,
    key,
    degraded,
    load,
    save,
    update,
    clear() { backend.removeItem(key); revision += 1; return { ok: true, scope, key, revision }; },
    get revision() { return revision; },
    // 模拟一次页面重建：用同一个后端新建一个仓库，看筛选条件还在不在
    rebuild() { return createFilterStore({ scope, storage: backend, key }); },
  };
}

// ---------------------------------------------------------------------------
// 两种对照布局：固定列数 vs 宽度自适应网格
// ---------------------------------------------------------------------------

export function columnWidthFor(width, count, {
  gap = 12, padding = 0, maxColumnWidthPx = 480,
} = {}) {
  const cols = Math.max(1, Math.floor(Number(count) || 1));
  const inner = Math.max(0, Number(width) - padding * 2);
  const available = Math.max(0, inner - gap * (cols - 1));
  const stretched = available / cols;
  const columnWidth = Math.min(maxColumnWidthPx, stretched);
  const used = columnWidth * cols + gap * (cols - 1);
  return {
    columns: cols,
    inner,
    columnWidth,
    used,
    wasted: Math.max(0, inner - used),
  };
}

// 固定列数：无论容器多宽都按同一个列数；窄屏列宽过窄、宽屏右侧空一大块。
export function compareLayouts(width, {
  fixedCount = 2,
  minColumnWidthPx = MIN_COLUMN_WIDTH_PX,
  gap = 12,
  padding = 0,
  maxColumnWidthPx = 480,
} = {}) {
  const adaptiveCount = columnsForWidth(Number(width) - padding * 2, { minColumnWidthPx });
  const fixed = columnWidthFor(width, fixedCount, { gap, padding, maxColumnWidthPx });
  const adaptive = columnWidthFor(width, adaptiveCount, { gap, padding, maxColumnWidthPx });
  // 列宽低于最小宽度的 20% 容差带视为「挤」，高于上限视为「拉宽后右侧留白」。
  // 用了 gap 后列宽天然略小于 min（n 列之间有 n-1 个 gap），容差正好吸收这部分。
  const fits = (w) => w < minColumnWidthPx * 0.8 ? 'tooNarrow' : (w > maxColumnWidthPx ? 'capped' : 'ok');
  return {
    width: Number(width),
    fixed: { count: fixedCount, ...fixed, fit: fits(fixed.columnWidth) },
    adaptive: { count: adaptiveCount, ...adaptive, fit: fits(adaptive.columnWidth) },
  };
}

// 反例：只在挂载时算一次列数。平板上先竖屏挂载，再开分屏，列表永远是初始列数。
export function createMountOnlyLayout(initialWidth, options = {}) {
  const count = columnsForWidth(initialWidth, options);
  return {
    count,
    seenWidth: Number(initialWidth),
    observe() { return { count, stale: true, seenWidth: this.seenWidth }; },
  };
}
