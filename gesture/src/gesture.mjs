
// 手势识别：点击/长按/滑动/缩放，阈值与误判
//
// 左滑删除相关的三块核心能力（对应题目三个坑）：
// 1. 与垂直滚动冲突：移动样本超过最小位移后，按「水平位移 / 垂直位移」比值做
//    一次性方向锁。比值阈值不是拍的常数，而是 calibrateDirection() 在
//    「横向误判率曲线 vs 纵向误判率曲线」交叉点上标定出来的；坐标先按项高归一，
//    保证阈值在矮项/高项列表上同口径、可迁移。
// 2. 快速滑动采样不足：up（抬手）坐标可能与最后一个 move 点相差很远，方向、位移、
//    速度一律以最后一个 move 样本为终点（没有 move 才回退 up），见
//    resolveGestureEndpoints() / classifyGestureEvents()。
// 3. 列表刷新删掉正在拖的项：本模块只做无状态的事件判定；按 key 重新查找在
//    list/src/list.mjs 的 createSwipeDeleteList 里实现。
//
// 所有判定都是输入序列的纯函数：同一份事件序列重放任意次，结果逐字段一致
// （标定用带种子的 PRNG，calibrateDirection() 重复运行也得到同一组常数）。

export function createRecognizer({ tapMs = 200, tapSlop = 8, longPressMs = 500, swipeMin = 40 } = {}) {
  let start = null;
  return {
    down(x, y, t) { start = { x, y, t }; },
    up(x, y, t) {
      if (!start) return { type: 'none' };
      const dt = t - start.t;
      const dx = x - start.x, dy = y - start.y;
      const dist = Math.hypot(dx, dy);
      const s = start; start = null;
      if (dt <= tapMs && dist <= tapSlop) return { type: 'tap', x, y };
      if (dist >= swipeMin) {
        const horizontal = Math.abs(dx) >= Math.abs(dy);
        return { type: 'swipe', dir: horizontal ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'), dist };
      }
      return { type: 'none' };
    },
    // 长按要在按下未抬起时判断
    checkLongPress(t) {
      if (!start) return false;
      return t - start.t >= longPressMs;
    },
    cancel() { start = null; },
  };
}

// 双指缩放：以两指距离比算倍率，带上下限
export function pinchScale(prev, next, { min = 0.5, max = 3 } = {}) {
  const d1 = Math.hypot(prev[0].x - prev[1].x, prev[0].y - prev[1].y);
  const d2 = Math.hypot(next[0].x - next[1].x, next[0].y - next[1].y);
  if (d1 <= 0) return 1;
  const s = d2 / d1;
  return Math.min(max, Math.max(min, s));
}

// ----------------------------------------------------------------------------
// 方向仲裁与阈值标定
// ----------------------------------------------------------------------------

// 标定固定种子：标定结果必须可重放，不能用 Math.random()。
export const CALIBRATION_SEED = 20261202;
// 标定参考项高（px）。标定坐标统一除以项高，运行时也按同一口径归一。
export const CALIBRATION_ITEM_HEIGHT = 56;
// 每个项高层、每个手势总体的样本数。N 越大，经验误判率的分辨率 1/N 越小。
export const CALIBRATION_SAMPLES_PER_STRATUM = 1000;
// 希望把「经验误判率上界 ≈ 1/N」压到的目标值（1%）；据此要求 N >= 100。
export const MISJUDGMENT_TARGET_BOUND = 0.01;
// 标定覆盖的项高分层：矮项 / 常规项 / 很高的项（题目反例）。
export const HEIGHT_STRATA = [48, 96, 240];
// 比值候选网格：q = |dx| / |dy|，步长 0.01，交叉点在相邻网格间线性插值。
export const RATIO_GRID_MIN = 0.5;
export const RATIO_GRID_MAX = 2.5;
export const RATIO_GRID_STEP = 0.01;

// 误判率上界的经验估计：N 个手势样本时，经验曲线的最小非零分辨率约为 1/N。
// 样本数不够，这个上界就压不下去（例如 N=20 时上界估到 0.05）。
export function misjudgmentUpperBound(sampleCount) {
  if (!Number.isFinite(sampleCount) || sampleCount <= 0) return Number.POSITIVE_INFINITY;
  return 1 / sampleCount;
}

// 确定性 PRNG（mulberry32）：同一 seed 产生同一序列，保证标定可重放。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 标准正态随机数（Box–Muller，源是确定性 rng）。
function gaussian(rng) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const randRange = (rng, lo, hi) => lo + (hi - lo) * rng();
const deg = (d) => (d * Math.PI) / 180;

// 水平/垂直位移比 q = |dx| / |dy|。dy 为 0 时：有水平位移 => Infinity（必判横向），
// 两者都为 0 => 0（交给最小位移闸门处理）。
export function axisRatio(dx, dy) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ay === 0) return ax === 0 ? 0 : Number.POSITIVE_INFINITY;
  return ax / ay;
}

export function ratioGrid({ min = RATIO_GRID_MIN, max = RATIO_GRID_MAX, step = RATIO_GRID_STEP } = {}) {
  const out = [];
  // 用整数步数生成，避免 0.01 浮点累加误差。
  const n = Math.round((max - min) / step);
  for (let i = 0; i <= n; i += 1) out.push(Math.round((min + i * step) * 1000) / 1000);
  return out;
}

// 解析触摸事件序列：分出 down / move[] / up，终点取「最后一个 move」。
// 兼容 {type:'down'|'move'|'up'|'cancel'} 与 DOM 风格 touchstart/touchmove/...。
export function resolveGestureEndpoints(events) {
  let down = null;
  let up = null;
  let cancelled = false;
  const moves = [];
  for (const e of events || []) {
    const type = e?.type ?? e?.phase;
    if (type === 'down' || type === 'start' || type === 'touchstart') {
      if (!down) down = e;
    } else if (type === 'move' || type === 'm' || type === 'touchmove') {
      moves.push(e);
    } else if (type === 'cancel' || type === 'touchcancel') {
      cancelled = true;
    } else if (type === 'up' || type === 'end' || type === 'touchend') {
      up = e;
    }
  }
  if (!down) return null;
  // 关键：快速滑动时抬起点坐标不可信，终点用最后一个移动点；
  // 只有全程没有 move（例如直接抬手）才回退到 up / down。
  const terminal = moves.length > 0 ? moves[moves.length - 1] : (up ?? down);
  return { down, moves, up, terminal, cancelled, usedLastMove: moves.length > 0 };
}

// 用最后至多 3 个 move 样本估速度（px/ms），同样不碰 up 坐标。
export function estimateVelocity(moves) {
  const window = (moves || []).slice(-3);
  if (window.length < 2) return { vx: 0, vy: 0 };
  const a = window[0];
  const b = window[window.length - 1];
  const dt = Number(b.t) - Number(a.t);
  if (!(dt > 0)) return { vx: 0, vy: 0 };
  return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
}

// 单次方向仲裁（纯几何）。
// 口径：先按项高归一 (nx, ny) = (dx/H, dy/H)，再用比值 q=|nx|/|ny| 与标定阈值
// R 比较；总行程 hypot(dx,dy) 小于最小位移 D 时返回 none（不锁方向，交给上层
// 继续采样 / 让列表原生滚动）。比值对均匀缩放不变，所以同一条手势在不同项高下
// 判定一致——这正是题目反例要求的性质；D 是触摸采样的物理行程下限（px），不随
// 项高缩放，否则高项会把正常斜滑误放给纵向滚动。
export function arbitrateAxis({
  dx = 0,
  dy = 0,
  itemHeight = CALIBRATION_ITEM_HEIGHT,
  ratioThreshold,
  minDistance,
} = {}) {
  const R = ratioThreshold ?? CALIBRATED_RATIO_THRESHOLD;
  const D = minDistance ?? CALIBRATED_MIN_DISPLACEMENT;
  const H = Number.isFinite(itemHeight) && itemHeight > 0 ? itemHeight : CALIBRATION_ITEM_HEIGHT;
  const nx = dx / H;
  const ny = dy / H;
  const ratio = axisRatio(nx, ny);
  const travel = Math.hypot(dx, dy);
  if (!(travel >= D)) {
    return { axis: 'none', dir: null, ratio, dx, dy, nx, ny, travel, ratioThreshold: R, minDistance: D };
  }
  if (ratio >= R) {
    return {
      axis: 'horizontal',
      dir: dx < 0 ? 'left' : dx > 0 ? 'right' : null,
      ratio, dx, dy, nx, ny, travel, ratioThreshold: R, minDistance: D,
    };
  }
  return {
    axis: 'vertical',
    dir: dy < 0 ? 'up' : dy > 0 ? 'down' : null,
    ratio, dx, dy, nx, ny, travel, ratioThreshold: R, minDistance: D,
  };
}

// 重放一条完整事件序列，返回确定性判定结果。同序列两次调用 deepEqual。
export function classifyGestureEvents(events, options = {}) {
  const resolved = resolveGestureEndpoints(events);
  if (!resolved) return { type: 'none', axis: 'none', reason: 'no-down', usedLastMove: false };
  if (resolved.cancelled) return { type: 'cancel', axis: 'cancel', usedLastMove: resolved.usedLastMove };
  const { down, moves, terminal, up, usedLastMove } = resolved;
  const dx = terminal.x - down.x;
  const dy = terminal.y - down.y;
  const arb = arbitrateAxis({ dx, dy, ...options });
  const velocity = estimateVelocity(moves);
  const base = {
    usedLastMove,
    sampleCount: moves.length + 1, // 含 down
    terminal: { x: terminal.x, y: terminal.y, t: terminal.t },
    upPoint: up ? { x: up.x, y: up.y, t: up.t } : null,
    velocity,
  };
  if (arb.axis === 'none') return { type: 'none', ...base, ...arb };
  if (arb.axis === 'horizontal') return { type: 'swipe', ...base, ...arb };
  return { type: 'scroll', ...base, ...arb };
}

// 有状态的触摸跟踪器：down/move/up/cancel 对应原生触摸事件，内部做一次性方向锁。
// move() 的快照里 axis 从 'pending' 变为 'horizontal'/'vertical' 后不再翻转，
// 从机制上消除「斜着滑一会儿被判横、一会儿被判纵」的抖动。
export function createTouchGesture(options = {}) {
  const opts = {
    ratioThreshold: CALIBRATED_RATIO_THRESHOLD,
    minDistance: CALIBRATED_MIN_DISPLACEMENT,
    itemHeight: CALIBRATION_ITEM_HEIGHT,
    ...options,
  };
  let state = null;

  function snapshot() {
    if (!state) return null;
    const term = state.moves.length > 0 ? state.moves[state.moves.length - 1] : state.down;
    const dx = term.x - state.down.x;
    const dy = term.y - state.down.y;
    return {
      active: true,
      locked: state.lock !== null,
      axis: state.lock ? state.lock.axis : 'pending',
      dir: state.lock ? state.lock.dir : null,
      dx, dy,
      ratio: axisRatio(dx, dy),
      travel: Math.hypot(dx, dy),
      moveCount: state.moves.length,
      lastMove: state.moves.length > 0 ? state.moves[state.moves.length - 1] : null,
    };
  }

  return {
    down(x, y, t = 0) {
      state = { down: { type: 'down', x, y, t }, moves: [], up: null, lock: null };
      return snapshot();
    },
    move(x, y, t = 0) {
      if (!state) return null;
      const p = { type: 'move', x, y, t };
      state.moves.push(p);
      if (!state.lock) {
        const arb = arbitrateAxis({ dx: p.x - state.down.x, dy: p.y - state.down.y, ...opts });
        if (arb.axis !== 'none') state.lock = arb;
      }
      return snapshot();
    },
    up(x, y, t = 0) {
      if (!state) return null;
      state.up = { type: 'up', x, y, t };
      const events = [state.down, ...state.moves, state.up];
      // 几何（终点/位移/速度）由 classifyGestureEvents 按「最后一个 move」算出；
      const finalResult = classifyGestureEvents(events, opts);
      const locked = state.lock;
      state = null;
      if (!locked) return finalResult;
      // 方向以移动中一次性锁存的仲裁为准：保证拖动过程中的事件归属（横滑跟随 /
      // 纵滚放行）与抬起后的删除判定一致，不会末尾一甩就翻案。
      return {
        ...finalResult,
        axis: locked.axis,
        dir: locked.dir,
        type: locked.axis === 'horizontal' ? 'swipe' : 'scroll',
        locked: true,
      };
    },
    cancel() {
      state = null;
      return { type: 'cancel', axis: 'cancel' };
    },
    snapshot,
    get active() {
      return state !== null;
    },
  };
}

// ----------------------------------------------------------------------------
// 标定：两条误判率曲线的交叉点 + 最小位移噪声地板
// ----------------------------------------------------------------------------

// 生成标定总体。几何是物理像素轨迹；项高只用于归一化口径与分层校验。
// 噪声/偏角取有重叠的分布（真实斜滑与纵向滚动在角度上本来就重叠），
// 这样两条误判曲线才会在一个非平凡阈值处交叉。
export function generateCalibrationPopulations({
  seed = CALIBRATION_SEED,
  perStratum = CALIBRATION_SAMPLES_PER_STRATUM,
  heights = HEIGHT_STRATA,
} = {}) {
  const rng = mulberry32(seed);
  const populations = { horizontal: [], vertical: [], jitter: [] };
  for (const itemHeight of heights) {
    for (let i = 0; i < perStratum; i += 1) {
      // 真·横向左滑：主行程 60..150px，轨迹相对水平轴的偏角 ~ N(0,22°)。
      const lh = randRange(rng, 60, 150);
      const theta = gaussian(rng) * deg(22);
      const hSign = rng() < 0.5 ? -1 : 1;
      populations.horizontal.push({
        itemHeight,
        dx: Math.round(hSign * lh * Math.cos(theta) + gaussian(rng) * 1.2),
        dy: Math.round(lh * Math.sin(theta) + gaussian(rng) * 1.2),
      });
      // 真·纵向滚动：主行程 90..260px，相对竖直轴的偏角 ~ N(0,18°)（带横向漂移）。
      const lv = randRange(rng, 90, 260);
      const phi = gaussian(rng) * deg(18);
      const vxSign = rng() < 0.5 ? -1 : 1;
      const vySign = rng() < 0.5 ? -1 : 1;
      populations.vertical.push({
        itemHeight,
        dx: Math.round(lv * Math.sin(phi) * vxSign + gaussian(rng) * 1.2),
        dy: Math.round(vySign * lv * Math.cos(phi) + gaussian(rng) * 1.2),
      });
      // 无方向意图的触碰抖动/采样噪声（点击附近的微移动），用于标定最小位移 D。
      populations.jitter.push({
        itemHeight,
        dx: Math.round(gaussian(rng) * 5),
        dy: Math.round(gaussian(rng) * 5),
      });
    }
  }
  return populations;
}

// 对一组候选比值计算两条经验误判率曲线：
//   horizontalMisjudge(R) = 真横向却被判纵向/不确定的比例（q < R）
//   verticalMisjudge(R)   = 真纵向却被判横向的比例（q >= R，即与滚动冲突的误判）
export function ratioMisjudgmentCurves(populations, ratios = ratioGrid()) {
  const h = populations.horizontal;
  const v = populations.vertical;
  return ratios.map((ratio) => {
    let hWrong = 0;
    let vWrong = 0;
    for (const g of h) if (axisRatio(g.dx, g.dy) < ratio) hWrong += 1;
    for (const g of v) if (axisRatio(g.dx, g.dy) >= ratio) vWrong += 1;
    return {
      ratio,
      horizontalMisjudgment: hWrong / h.length,
      verticalMisjudgment: vWrong / v.length,
      horizontalWrongCount: hWrong,
      verticalWrongCount: vWrong,
    };
  });
}

// 在单调曲线上找 errH - errV 的零点，相邻网格间线性插值。
export function findCrossing(curve) {
  for (let i = 0; i < curve.length - 1; i += 1) {
    const a = curve[i];
    const b = curve[i + 1];
    const da = a.horizontalMisjudgment - a.verticalMisjudgment;
    const db = b.horizontalMisjudgment - b.verticalMisjudgment;
    if (da === 0) {
      return { ratio: a.ratio, errorRate: a.horizontalMisjudgment, index: i, interpolated: false };
    }
    if (da < 0 && db > 0) {
      const frac = -da / (db - da);
      const ratio = Math.round((a.ratio + (b.ratio - a.ratio) * frac) * 1000) / 1000;
      // 交叉点处两条曲线的误差率（同样线性插值）。
      const eh = a.horizontalMisjudgment + (b.horizontalMisjudgment - a.horizontalMisjudgment) * frac;
      const ev = a.verticalMisjudgment + (b.verticalMisjudgment - a.verticalMisjudgment) * frac;
      return { ratio, errorRate: (eh + ev) / 2, horizontalError: eh, verticalError: ev, index: i, interpolated: true };
    }
  }
  return null;
}

// 最小位移 D：取抖动总体行程（hypot）在「1 - 1/N」分位处向上取整。
// 含义：以 N 个噪声样本估出的误触发上界 1/N 为目标，D 把无意图抖动挡在门外。
export function calibrateMinDisplacement(jitter, { boundSampleCount = jitter.length } = {}) {
  const travel = jitter.map((g) => Math.hypot(g.dx, g.dy)).sort((a, b) => a - b);
  const n = travel.length;
  const targetBound = misjudgmentUpperBound(boundSampleCount);
  const q = Math.min(1, Math.max(0, 1 - targetBound));
  const pos = Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1));
  const quantile = travel[pos];
  const minDistance = Math.max(1, Math.ceil(quantile));
  const falseTriggerRate = travel.filter((t) => t >= minDistance).length / n;
  return {
    minDistance,
    quantile,
    sampleCount: n,
    bound: targetBound,
    achievedFalseTriggerRate: falseTriggerRate,
  };
}

// 完整标定：返回两个交付常数（ratioThreshold / minDisplacement）与全部证据。
// 纯确定性：相同 seed/参数 => 相同结果。
export function calibrateDirection(options = {}) {
  const {
    seed = CALIBRATION_SEED,
    perStratum = CALIBRATION_SAMPLES_PER_STRATUM,
    heights = HEIGHT_STRATA,
    ratios = ratioGrid(),
    validationSeed = (seed ^ 0x9e3779b9) >>> 0,
  } = options;

  const populations = generateCalibrationPopulations({ seed, perStratum, heights });
  const curve = ratioMisjudgmentCurves(populations, ratios);
  const crossing = findCrossing(curve);
  if (!crossing) throw new Error('标定失败：误判率曲线在候选比值网格内没有交叉点');

  const minDisp = calibrateMinDisplacement(populations.jitter);

  // 按项高分层各自求交叉点：归一化口径下它们应彼此接近，证明阈值可跨项高迁移。
  const strata = heights.map((H) => {
    const sub = {
      horizontal: populations.horizontal.filter((g) => g.itemHeight === H),
      vertical: populations.vertical.filter((g) => g.itemHeight === H),
      jitter: populations.jitter.filter((g) => g.itemHeight === H),
    };
    const subCurve = ratioMisjudgmentCurves(sub, ratios);
    const subCross = findCrossing(subCurve);
    return {
      itemHeight: H,
      sampleCount: sub.horizontal.length + sub.vertical.length,
      crossingRatio: subCross ? subCross.ratio : null,
      crossingErrorRate: subCross ? subCross.errorRate : null,
    };
  });
  const crossingRatios = strata.map((s) => s.crossingRatio).filter((r) => r !== null);
  const stratumSpread = crossingRatios.length
    ? Math.max(...crossingRatios) - Math.min(...crossingRatios)
    : null;

  // 留出总体（不同种子，不参与定阈值）评估最终规则的混淆情况。
  const validation = generateCalibrationPopulations({ seed: validationSeed, perStratum, heights });
  const rule = { ratioThreshold: crossing.ratio, minDistance: minDisp.minDistance, itemHeight: CALIBRATION_ITEM_HEIGHT };
  let hAsV = 0;
  let vAsH = 0;
  let jitterTrigger = 0;
  for (const g of validation.horizontal) {
    const r = arbitrateAxis({ dx: g.dx, dy: g.dy, ...rule });
    if (r.axis !== 'horizontal') hAsV += 1;
  }
  for (const g of validation.vertical) {
    const r = arbitrateAxis({ dx: g.dx, dy: g.dy, ...rule });
    if (r.axis === 'horizontal') vAsH += 1;
  }
  for (const g of validation.jitter) {
    const r = arbitrateAxis({ dx: g.dx, dy: g.dy, ...rule });
    if (r.axis === 'horizontal') jitterTrigger += 1;
  }
  const vTotal = validation.vertical.length;
  const hTotal = validation.horizontal.length;
  const jTotal = validation.jitter.length;

  const totalGestureSamples = populations.horizontal.length + populations.vertical.length;
  return {
    schemaVersion: 1,
    method: 'ratio-crossing-of-horizontal-and-vertical-misjudgment-curves + jitter-noise-floor-at-1/N',
    seed,
    validationSeed,
    tolerance: 0.2,
    constants: {
      ratioThreshold: crossing.ratio,
      minDisplacement: minDisp.minDistance,
      itemHeight: CALIBRATION_ITEM_HEIGHT,
    },
    crossing: {
      ...crossing,
      gridMin: ratios[0],
      gridMax: ratios[ratios.length - 1],
      gridStep: RATIO_GRID_STEP,
    },
    sampleBound: {
      gestureSamples: totalGestureSamples,
      bound: misjudgmentUpperBound(totalGestureSamples),
      targetBound: MISJUDGMENT_TARGET_BOUND,
      sufficient: misjudgmentUpperBound(totalGestureSamples) <= MISJUDGMENT_TARGET_BOUND,
    },
    minDisplacementCalibration: minDisp,
    heightStrata: strata,
    stratumCrossingSpread: stratumSpread,
    validation: {
      horizontalSamples: hTotal,
      verticalSamples: vTotal,
      jitterSamples: jTotal,
      horizontalMisjudgmentRate: hAsV / hTotal,
      verticalMisjudgmentRate: vAsH / vTotal,
      jitterFalseTriggerRate: jitterTrigger / jTotal,
    },
    curve,
  };
}

// 模块加载时用固定种子标定一次，导出的两个常数与标定结果严格同源，
// 不存在「脚本算出一套、代码写死另一套」的漂移。
export const DIRECTION_CALIBRATION = calibrateDirection();
export const CALIBRATED_RATIO_THRESHOLD = DIRECTION_CALIBRATION.constants.ratioThreshold;
export const CALIBRATED_MIN_DISPLACEMENT = DIRECTION_CALIBRATION.constants.minDisplacement;

// 语义化别名，方便不同调用方按习惯命名。
export const RATIO_THRESHOLD = CALIBRATED_RATIO_THRESHOLD;
export const MIN_DISPLACEMENT = CALIBRATED_MIN_DISPLACEMENT;
export const MIN_SWIPE_DISTANCE = CALIBRATED_MIN_DISPLACEMENT;

// 接口别名：同一实现的不同命名，便于按「标定阈值 / 滑动方向判定」语义检索。
export { calibrateDirection as calibrateThreshold };
export { classifyGestureEvents as classifySwipeDirection };
export { createTouchGesture as createSwipeTracker };
