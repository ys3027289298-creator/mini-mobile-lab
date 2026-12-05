// 响应式列表列数题的「可执行规格」：
//
// 题面没有给具体设备尺寸与拖拽速度，这里固定一份常见设备尺寸序列和一次
// 确定性的边界拖拽模拟，三个交付结论全部由 responsive.mjs 的公式/规则导出：
//   结论 1（监听维度）：resize + orientationchange 都挂，判定量取容器实际宽度；
//           固定序列里分屏那一步只有 resize、没有方向变化，只监听方向会漏。
//   结论 2（滞回区间）：常见拖拽速度 400 px/s × 沉降间隔 100 ms = 40 px，
//           两列↔三列的进入/退出阈值各偏 20 px；同一串边界拖拽采样重放两次，
//           无滞回时列数来回跳 N 次，有滞回时只在越过阈值时切一次。
//   结论 3（状态存放）：筛选条件不跨会话 → sessionStorage；跨会话 → localStorage。
//           页面重建（转屏新建组件）后 load 回来，条件不丢。
//
// 本模块无随机、无时钟、无 IO；同一份输入运行任意次结果相同。

import {
  MIN_COLUMN_WIDTH_PX,
  TYPICAL_DRAG_SPEED_PX_PER_S,
  SETTLE_INTERVAL_MS,
  HYSTERESIS_PX,
  MAX_WAIT_MS,
  SIZE_EVENT_TYPES,
  columnsForWidth,
  columnThresholds,
  nextColumnCount,
  createResponsiveColumns,
  replaySizeSequence,
  createFilterStore,
  createMemoryStorage,
  chooseStorageScope,
  compareLayouts,
  createMountOnlyLayout,
  FILTER_STORAGE_KEY,
} from './responsive.mjs';

export {
  MIN_COLUMN_WIDTH_PX,
  TYPICAL_DRAG_SPEED_PX_PER_S,
  SETTLE_INTERVAL_MS,
  HYSTERESIS_PX,
  SIZE_EVENT_TYPES,
  createResponsiveColumns,
  createFilterStore,
  compareLayouts,
};

// ---------------------------------------------------------------------------
// 固定设备尺寸序列（宽度取容器实际宽度，含分屏与自由窗口）
// ---------------------------------------------------------------------------

export const SCENARIO_SIZES = Object.freeze([
  { id: 'phone-portrait', label: '手机竖屏', width: 390, height: 844, orientation: 'portrait', source: 'attach' },
  { id: 'phone-landscape', label: '手机横屏', width: 844, height: 390, orientation: 'landscape', source: 'orientationchange' },
  { id: 'tablet-portrait', label: '平板竖屏', width: 834, height: 1194, orientation: 'portrait', source: 'orientationchange' },
  { id: 'tablet-split-half', label: '平板分屏（窗口变窄、方向不变）', width: 507, height: 1194, orientation: 'portrait', source: 'resize' },
  { id: 'tablet-split-wide', label: '平板分屏拖宽（方向仍未变）', width: 760, height: 1194, orientation: 'portrait', source: 'resize' },
  { id: 'tablet-landscape', label: '平板横屏', width: 1194, height: 834, orientation: 'landscape', source: 'orientationchange' },
  { id: 'desktop-narrow', label: '桌面窄窗（自由拖拽）', width: 640, height: 900, orientation: 'portrait', source: 'resize' },
  { id: 'desktop-wide', label: '桌面宽窗（自由拖拽）', width: 1440, height: 900, orientation: 'landscape', source: 'resize' },
]);

// 每一步的列数（无滞回的静态公式，用于对照）与滞回后的列数
export const SCENARIO_STATIC_COUNTS = Object.freeze(
  SCENARIO_SIZES.map((s) => Object.freeze({
    id: s.id, width: s.width, source: s.source,
    staticCount: columnsForWidth(s.width, { minColumnWidthPx: MIN_COLUMN_WIDTH_PX }),
  })),
);

// 结论 1 的证据：哪些步骤只有 resize、没有方向变化
export const SCENARIO_RESIZE_ONLY_STEPS = Object.freeze(
  SCENARIO_SIZES.filter((s) => s.source === 'resize').map((s) => s.id),
);

// 结论 2：边界拖拽的确定性模拟
//
// 模拟用户在 840px 附近（三列基准 = 3 × 280，滞回 ±20）来回拖窗口：拖拽速度
// 400 px/s，每 16 ms 采一个宽度，指针在目标位置带 4px 幅度的确定性扰动脉冲
// （周期 7 的固定序列，不用随机）。轨迹：向右到 852（刚越过进入阈值 860 之下），
// 回拖到 828，再向右到 850。这个区间正落在「无滞回会跳、有滞回不跳」的窄带里。
// 对每个采样做「无滞回公式」与「有滞回状态机」两种判定，数切换次数。
function dragPerturbation(k) {
  // 确定性抖动：4px 幅度、周期 7 的序列，无随机
  const seq = [0, 3, -2, 4, -4, 1, -3];
  return seq[k % seq.length];
}

export function simulateBoundaryDrag({
  from = 830,
  to = 852,
  returnTo = 828,
  againTo = 850,
  speedPxPerS = TYPICAL_DRAG_SPEED_PX_PER_S,
  sampleMs = 16,
  jitterPx = 4,
  minColumnWidthPx = MIN_COLUMN_WIDTH_PX,
  hysteresisPx = HYSTERESIS_PX,
} = {}) {
  const samples = [];
  const pushLeg = (a, b) => {
    const dir = Math.sign(b - a);
    const n = Math.max(1, Math.round(Math.abs(b - a) / (speedPxPerS * sampleMs / 1000)));
    for (let i = 1; i <= n; i++) {
      const base = a + (b - a) * (i / n);
      samples.push({ base, width: base + dragPerturbation(samples.length) * (jitterPx / 4) });
    }
  };
  pushLeg(from, to);
  pushLeg(to, returnTo);
  pushLeg(returnTo, againTo);

  // 无滞回：每次采样直接套公式
  let plain = columnsForWidth(samples[0].width, { minColumnWidthPx });
  let plainFlips = 0;
  const plainSeq = samples.map((s) => {
    const c = columnsForWidth(s.width, { minColumnWidthPx });
    if (c !== plain) { plainFlips += 1; plain = c; }
    return c;
  });

  // 有滞回：状态机逐个采样推进
  let held = columnsForWidth(samples[0].width, { minColumnWidthPx });
  let heldFlips = 0;
  const heldSeq = samples.map((s) => {
    const r = nextColumnCount(s.width, held, { minColumnWidthPx, hysteresisPx });
    if (r.count !== held) { heldFlips += 1; held = r.count; }
    return held;
  });

  const deterministic = replaySizeSequence(
    samples.map((s, i) => ({ at: i * sampleMs, width: Math.round(s.width), type: 'resize' })),
    { minColumnWidthPx, hysteresisPx, settleMs: 0, maxWaitMs: 0 },
  );

  return {
    sampleCount: samples.length,
    withoutHysteresis: { flips: plainFlips, sequence: plainSeq },
    withHysteresis: { flips: heldFlips, sequence: heldSeq },
    columnsAt: columnThresholds(3, { minColumnWidthPx, hysteresisPx }),
    replayFinalCount: deterministic.finalCount,
    deterministicSequence: deterministic.counts,
  };
}

// 边界拖拽的确定性结论（模块加载时算好）
export const BOUNDARY_DRAG = simulateBoundaryDrag();

// 结论 3：筛选条件在页面重建后仍在
export const SCENARIO_FILTERS = Object.freeze({
  keyword: '降噪耳机',
  category: 'audio',
  priceMax: 1500,
  inStockOnly: true,
  sortBy: 'sales',
});

export function filterPersistenceReport() {
  // 不跨会话：session 作用域 + 同一个后端模拟「转屏后页面组件重建」
  const sessionBackend = createMemoryStorage();
  const session = createFilterStore({ scope: chooseStorageScope({ crossSession: false }), storage: sessionBackend });
  session.save(SCENARIO_FILTERS);
  const afterRebuild = createFilterStore({ scope: session.scope, storage: sessionBackend }).load();

  // 跨会话：local 作用域 + 同一个后端模拟「冷启动后新进程」
  const localBackend = createMemoryStorage();
  const local = createFilterStore({ scope: chooseStorageScope({ crossSession: true }), storage: localBackend });
  local.save(SCENARIO_FILTERS);
  const afterColdStart = createFilterStore({ scope: local.scope, storage: localBackend }).load();

  // 同一份条件序列化两次逐字节一致
  const storeA = createFilterStore({ scope: 'memory' });
  storeA.save(SCENARIO_FILTERS);
  const rawB = storeA.load().filters;
  const storeB = createFilterStore({ scope: 'memory' });
  storeB.save({ ...SCENARIO_FILTERS });
  const rawC = storeB.load().filters;

  return {
    scopeWithoutCrossSession: session.scope,
    scopeWithCrossSession: local.scope,
    session: {
      scope: session.scope,
      survivesPageRebuild: afterRebuild.found,
      filters: afterRebuild.filters,
    },
    local: {
      scope: local.scope,
      survivesColdStart: afterColdStart.found,
      filters: afterColdStart.filters,
    },
    stableSerialization: JSON.stringify(rawB) === JSON.stringify(rawC),
  };
}

// 三种布局对照：固定列数 / 宽度自适应网格 / 挂载时只算一次（反例）
// 反例的初始宽度取平板竖屏 834：先在竖屏挂载、再开分屏是最常见的触发路径。
export function layoutComparisonReport() {
  return SCENARIO_SIZES.map((s) => {
    const cmp = compareLayouts(s.width, { fixedCount: 2, minColumnWidthPx: MIN_COLUMN_WIDTH_PX });
    const mountWidth = SCENARIO_SIZES.find((x) => x.id === 'tablet-portrait').width;
    const mountOnly = createMountOnlyLayout(mountWidth, { minColumnWidthPx: MIN_COLUMN_WIDTH_PX });
    const mountOnlyNow = mountOnly.observe();
    return Object.freeze({
      id: s.id,
      width: s.width,
      source: s.source,
      fixed: { count: cmp.fixed.count, columnWidth: Math.round(cmp.fixed.columnWidth), wasted: Math.round(cmp.fixed.wasted), fit: cmp.fixed.fit },
      adaptive: { count: cmp.adaptive.count, columnWidth: Math.round(cmp.adaptive.columnWidth), wasted: Math.round(cmp.adaptive.wasted), fit: cmp.adaptive.fit },
      mountOnly: { count: mountOnlyNow.count, stale: mountOnlyNow.stale },
    });
  });
}

// ---------------------------------------------------------------------------
// 三个交付结论汇总（DESIGN.md / bench 报告 / 测试都引用它）
// ---------------------------------------------------------------------------

const dragPlainFlips = BOUNDARY_DRAG.withoutHysteresis.flips;
const dragHeldFlips = BOUNDARY_DRAG.withHysteresis.flips;

export const CONCLUSIONS = Object.freeze({
  listening: Object.freeze({
    index: 1,
    title: '监听的维度：尺寸 + 方向都挂，判定量取容器实际宽度',
    eventTypes: SIZE_EVENT_TYPES,
    widthMetric: 'container.getBoundingClientRect().width（内容盒），不用 window.innerWidth',
    formula: 'columns = max(1, floor(containerWidth / minColumnWidth))',
    minColumnWidthPx: MIN_COLUMN_WIDTH_PX,
    toleranceBand: [MIN_COLUMN_WIDTH_PX * 0.8, MIN_COLUMN_WIDTH_PX * 1.2],
    resizeOnlySteps: SCENARIO_RESIZE_ONLY_STEPS,
    staticCounts: SCENARIO_STATIC_COUNTS,
  }),
  hysteresis: Object.freeze({
    index: 2,
    title: '断点的滞回区间：进入阈值宽、退出阈值窄，差值由拖拽速度定',
    dragSpeedPxPerS: TYPICAL_DRAG_SPEED_PX_PER_S,
    settleIntervalMs: SETTLE_INTERVAL_MS,
    hysteresisPx: HYSTERESIS_PX,
    halfBandPx: HYSTERESIS_PX / 2,
    toleranceBand: [HYSTERESIS_PX * 0.8, HYSTERESIS_PX * 1.2],
    formula: 'H = dragSpeed × settleInterval = 400 px/s × 0.1 s = 40 px；'
      + '两列→三列要 ≥ 3·min + H/2，三列→两列要 ≤ 3·min − H/2',
    maxWaitMs: MAX_WAIT_MS,
    boundaryDrag: Object.freeze({
      sampleCount: BOUNDARY_DRAG.sampleCount,
      flipsWithoutHysteresis: dragPlainFlips,
      flipsWithHysteresis: dragHeldFlips,
      threeColumnWindow: BOUNDARY_DRAG.columnsAt,
      deterministicFinalCount: BOUNDARY_DRAG.replayFinalCount,
    }),
  }),
  persistence: Object.freeze({
    index: 3,
    title: '状态的存放位置：页面之外，作用域按是否跨会话定',
    defaultScope: chooseStorageScope({ crossSession: false }),
    crossSessionScope: chooseStorageScope({ crossSession: true }),
    storageKey: FILTER_STORAGE_KEY,
    rule: '不跨会话 → sessionStorage（转屏/页面重建/WebView 重载都保留，冷启动清空）；'
      + '需要跨会话 → localStorage。状态归 store 不归页面组件。',
    filters: SCENARIO_FILTERS,
    report: Object.freeze(filterPersistenceReport()),
  }),
});

export function buildReport() {
  return {
    conclusions: CONCLUSIONS,
    drag: BOUNDARY_DRAG,
    layouts: layoutComparisonReport(),
    persistence: filterPersistenceReport(),
  };
}
