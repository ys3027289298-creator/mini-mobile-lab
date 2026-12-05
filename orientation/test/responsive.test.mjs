import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  readContainerWidth,
  attachSizeListeners,
  createResponsiveColumns,
  replaySizeSequence,
  createFilterStore,
  createMemoryStorage,
  chooseStorageScope,
  stableStringify,
  compareLayouts,
  createMountOnlyLayout,
} from '../src/responsive.mjs';
import {
  simulateBoundaryDrag,
  SCENARIO_SIZES,
  SCENARIO_STATIC_COUNTS,
  SCENARIO_RESIZE_ONLY_STEPS,
  BOUNDARY_DRAG,
} from '../src/layout-scenario.mjs';

const within20 = (v, ref) => v >= ref * 0.8 && v <= ref * 1.2;

// ---------------------------------------------------------------------------
// 结论 1：按容器宽度算列数（列数 = 宽度 / 单列最小宽度的整数部分）
// ---------------------------------------------------------------------------

test('结论 1：单列最小宽度 280，且在 ±20% 带 [224, 336] 内', () => {
  assert.equal(MIN_COLUMN_WIDTH_PX, 280);
  assert.ok(within20(MIN_COLUMN_WIDTH_PX, 280));
  assert.deepEqual([MIN_COLUMN_WIDTH_PX * 0.8, MIN_COLUMN_WIDTH_PX * 1.2], [224, 336]);
});

test('列数公式：宽度除以单列最小宽度取整', () => {
  assert.equal(columnsForWidth(280), 1);
  assert.equal(columnsForWidth(559), 1);
  assert.equal(columnsForWidth(560), 2);
  assert.equal(columnsForWidth(839), 2);
  assert.equal(columnsForWidth(840), 3);
  assert.equal(columnsForWidth(1440), 5);
});

test('至少一列；非法宽度不抛错', () => {
  assert.equal(columnsForWidth(0), 1);
  assert.equal(columnsForWidth(-10), 1);
  assert.equal(columnsForWidth('abc'), 1);
  assert.equal(columnsForWidth(Infinity), 1);
  assert.equal(columnsForWidth(undefined), 1);
});

test('minColumnWidthPx 非法配置抛错', () => {
  assert.throws(() => columnsForWidth(800, { minColumnWidthPx: 0 }), /bad minColumnWidthPx/);
});

// ---------------------------------------------------------------------------
// 结论 2：双阈值滞回
// ---------------------------------------------------------------------------

test('结论 2：滞回 40px = 400 px/s × 100 ms，且在 ±20% 带 [32, 48] 内', () => {
  assert.equal(TYPICAL_DRAG_SPEED_PX_PER_S, 400);
  assert.equal(SETTLE_INTERVAL_MS, 100);
  assert.equal(HYSTERESIS_PX, 40);
  assert.ok(within20(HYSTERESIS_PX, 40));
  assert.ok(within20(TYPICAL_DRAG_SPEED_PX_PER_S, 400));
});

test('三列的双阈值：进入 860，退出 820', () => {
  assert.deepEqual(columnThresholds(3), { base: 840, enterAt: 860, exitBelow: 820 });
});

test('两列→三列要宽阈值：839 仍两列，860 才三列', () => {
  assert.equal(nextColumnCount(839, 2).count, 2);
  assert.equal(nextColumnCount(850, 2).count, 2); // 在滞回带内，不动
  assert.equal(nextColumnCount(860, 2).count, 3);
  assert.equal(nextColumnCount(839, 2).natural, 2);
  assert.equal(nextColumnCount(860, 2).natural, 3);
});

test('三列→两列要窄阈值：跌破 820 才两列（820 仍三列）', () => {
  assert.equal(nextColumnCount(821, 3).count, 3);
  assert.equal(nextColumnCount(820, 3).count, 3); // [820, 860) 是滞回带，820 仍在带内
  assert.equal(nextColumnCount(819, 3).count, 2);
  assert.equal(nextColumnCount(830, 3).count, 3); // 静态公式会给 2，滞回保持 3
  assert.equal(nextColumnCount(830, 3).natural, 2);
});
test('滞回带内：两列与三列都保持原状', () => {
  for (let w = 820; w <= 859; w += 5) {
    assert.equal(nextColumnCount(w, 2).count, 2, `w=${w} 不应该变成三列`);
    assert.equal(nextColumnCount(w, 3).count, 3, `w=${w} 不应该变回两列`);
  }
});

test('跨度大时一次到位（转屏从 1 列直接到多列，不逐档跳）', () => {
  assert.equal(nextColumnCount(900, 2).count, 3);
  assert.equal(nextColumnCount(1440, 1).count, 5); // 竖屏转宽屏直接到 5 列
  assert.equal(nextColumnCount(1200, 2).count, 4);
  assert.equal(nextColumnCount(100, 5).count, 1);
});test('无滞回时边界附近来回跳，有滞回时不跳', () => {
  const d = simulateBoundaryDrag();
  assert.ok(d.withoutHysteresis.flips >= 2, `无滞回应在边界来回跳，实测 ${d.withoutHysteresis.flips} 次`);
  assert.equal(d.withHysteresis.flips, 0, '滞回带内应保持同一列数');
  assert.equal(d.replayFinalCount, d.withHysteresis.sequence.at(-1));
});

test('同一串边界拖拽重放两次，列数序列完全相同', () => {
  const a = simulateBoundaryDrag();
  const b = simulateBoundaryDrag();
  assert.deepEqual(a.withoutHysteresis.sequence, b.withoutHysteresis.sequence);
  assert.deepEqual(a.withHysteresis.sequence, b.withHysteresis.sequence);
  assert.deepEqual(a.deterministicSequence, b.deterministicSequence);
});

// ---------------------------------------------------------------------------
// 结论 1 的监听：尺寸 + 方向都挂，判定量是容器宽度
// ---------------------------------------------------------------------------

test('监听事件同时包含 resize 与 orientationchange', () => {
  assert.ok(SIZE_EVENT_TYPES.includes('resize'));
  assert.ok(SIZE_EVENT_TYPES.includes('orientationchange'));
});

test('attachSizeListeners 两个事件都注册，解绑后都移除', () => {
  const registered = [];
  const removed = [];
  const source = {
    addEventListener(type, fn) { registered.push([type, fn]); },
    removeEventListener(type, fn) { removed.push([type, fn]); },
  };
  const detach = attachSizeListeners(source, () => {});
  assert.equal(registered.length, SIZE_EVENT_TYPES.length);
  assert.ok(registered.some(([t]) => t === 'resize'));
  assert.ok(registered.some(([t]) => t === 'orientationchange'));
  detach();
  assert.equal(removed.length, registered.length);
});

test('事件回调带上事件类型', () => {
  const seen = [];
  const source = {
    addEventListener(type, fn) { fn({ type }); },
    removeEventListener() {},
  };
  attachSizeListeners(source, (e) => seen.push(e.type));
  assert.deepEqual(seen.sort(), [...SIZE_EVENT_TYPES].sort());
});

test('非法 source 返回 null', () => {
  assert.equal(attachSizeListeners(null, () => {}), null);
  assert.equal(attachSizeListeners({}, () => {}), null);
});

test('容器宽度取 getBoundingClientRect，不取窗口宽度', () => {
  // 分屏：窗口 1194，容器只有 507
  const container = { getBoundingClientRect: () => ({ width: 507, height: 1194 }) };
  assert.equal(readContainerWidth(container), 507);
});

test('没有 rect 时回退 clientWidth', () => {
  assert.equal(readContainerWidth({ clientWidth: 640 }), 640);
});

test('量不到宽度返回 0，而不是拿 window.innerWidth 凑数', () => {
  assert.equal(readContainerWidth({ innerWidth: 1440 }), 0);
  assert.equal(readContainerWidth(null), 0);
});

// ---------------------------------------------------------------------------
// 有状态布局：启动同步量一次，之后事件防抖 + 滞回
// ---------------------------------------------------------------------------

test('挂载时同步量一次：首帧前就有列数', () => {
  const grid = createResponsiveColumns();
  const r = grid.attach(840);
  assert.equal(r.ok, true);
  assert.equal(r.count, 3);
  assert.equal(grid.count, 3);
  assert.equal(grid.transitions.at(-1).trigger, 'attach');
});

test('挂载时宽度非法被拒', () => {
  const grid = createResponsiveColumns();
  assert.equal(grid.attach(0).reason, 'bad_width');
  assert.equal(grid.attach(undefined, undefined).ok, false);
});

test('重复挂载被拒', () => {
  const grid = createResponsiveColumns();
  grid.attach(500);
  assert.equal(grid.attach(900).reason, 'already_attached');
});

test('尺寸事件在沉降间隔内合并，到点才按滞回提交', () => {
  let t = 0;
  const grid = createResponsiveColumns({ now: () => t });
  grid.attach(600, 0); // 2 列
  assert.equal(grid.observe({ width: 870, at: 10 }).settled, false);
  assert.equal(grid.flush(20).settled, false);
  assert.equal(grid.count, 2);
  const f = grid.flush(110); // 10 + 100
  assert.equal(f.settled, true);
  assert.equal(f.count, 3);
});

test('连续拖拽不停：maxWait 兜底，不会永远挂着', () => {
  const grid = createResponsiveColumns({ now: () => 0 });
  grid.attach(600, 0);
  for (let i = 1; i <= 20; i++) grid.observe({ width: 870, at: i * 30 });
  // 每 30ms 来一次，lastAt 一直往后推，单看 settleMs 永远不够；但 firstAt 到
  // maxWait(200) 时就该提交：firstAt=30，dueAt=min(lastAt+100, 30+200)=230。
  const f = grid.flush(600); // 必须 >= 最后一次事件的时间（600），否则按乱序丢弃
  assert.equal(f.settled, true);
  assert.equal(grid.count, 3);
});

test('乱序回调直接丢弃，保证重放一致', () => {
  const grid = createResponsiveColumns();
  grid.attach(600, 100);
  assert.equal(grid.observe({ width: 900, at: 90 }).reason, 'stale');
  assert.equal(grid.observe({ width: 900, at: 120 }).ok, true);
});

test('挂上后按事件宽度判定，不是挂载时缓存的那一个宽度', () => {
  const grid = createResponsiveColumns({ now: () => 0, settleMs: 0, maxWaitMs: 0 });
  grid.attach(390, 0); // 手机竖屏 1 列
  grid.observe({ width: 834, at: 100, type: 'resize' }); // 分屏/展开
  grid.flush(100);
  assert.equal(grid.count, 2);
  grid.observe({ width: 1194, at: 300, type: 'orientationchange' });
  grid.flush(300);
  assert.equal(grid.count, 4);
});

test('只监听方向变化的旧逻辑：分屏那一步列数不变（反例）', () => {
  const sizes = [
    { at: 0, width: 390, type: 'attach', orientation: 'portrait' },
    { at: 100, width: 834, type: 'orientationchange', orientation: 'portrait' }, // 其实这是初始竖屏平板
    { at: 200, width: 507, type: 'resize', orientation: 'portrait' },            // 开分屏
  ];
  // 只把 orientationchange 交给布局，resize 事件被丢弃
  const orientationOnly = replaySizeSequence(
    sizes.filter((s) => s.type !== 'resize'),
    { settleMs: 0, maxWaitMs: 0 },
  );
  const full = replaySizeSequence(sizes, { settleMs: 0, maxWaitMs: 0 });
  // 只监听方向时最后一步 resize 根本没进布局，列数停在平板竖屏的 2 列；
  // 两个都监听时，分屏把 507 宽度算进去，落到 1 列。
  assert.deepEqual(orientationOnly.counts, [1, 2]);
  assert.equal(orientationOnly.finalCount, 2, '只监听方向：分屏后仍停在 2 列');
  assert.deepEqual(full.counts, [1, 2, 1]);
  assert.equal(full.finalCount, 1, '分屏后取容器宽度 507 → 507/280 取整 = 1 列');
});

test('重放设备序列两次，列数与转移序列逐字段相同', () => {
  const sizes = [
    { at: 0, width: 390, type: 'attach' },
    { at: 100, width: 844, type: 'orientationchange' },
    { at: 200, width: 834, type: 'orientationchange' },
    { at: 300, width: 507, type: 'resize' },
    { at: 400, width: 760, type: 'resize' },
    { at: 500, width: 1194, type: 'orientationchange' },
    { at: 600, width: 640, type: 'resize' },
    { at: 700, width: 1440, type: 'resize' },
  ];
  const a = replaySizeSequence(sizes, { settleMs: 0, maxWaitMs: 0 });
  const b = replaySizeSequence(sizes, { settleMs: 0, maxWaitMs: 0 });
  assert.deepEqual(a, b);
  assert.deepEqual(a.counts, [1, 2, 2, 1, 2, 4, 2, 5]); // 未开滞回时的公式值（settle=0 也不改滞回）
});

test('滞回在设备序列里改变边界结果：已在高列数时，回落到边界带内不降', () => {
  const grid = createResponsiveColumns({ settleMs: 0, maxWaitMs: 0 });
  grid.attach(1194, 0); // 4 列
  grid.observe({ width: 850, at: 100 });
  grid.flush(100);
  // 850 静态是 3 列，但 [820, 860) 带内——从 4 列回落到 3 列要跌破 3·min−20=820
  assert.equal(grid.count, 3); // down = floor(870/280) = 3，所以 4→3 是允许的
  grid.observe({ width: 830, at: 200 });
  grid.flush(200);
  assert.equal(grid.count, 3); // 830 在带内，保持 3
  grid.observe({ width: 819, at: 300 });
  grid.flush(300);
  assert.equal(grid.count, 2);
});

// ---------------------------------------------------------------------------
// 结论 3：状态存在页面之外，作用域按是否跨会话定
// ---------------------------------------------------------------------------

test('结论 3：不跨会话用 session，跨会话用 local', () => {
  assert.equal(chooseStorageScope({ crossSession: false }), 'session');
  assert.equal(chooseStorageScope({ crossSession: true }), 'local');
  assert.equal(chooseStorageScope(), 'session');
});

test('筛选条件在页面重建后还在（session 作用域）', () => {
  const backend = createMemoryStorage();
  const page1 = createFilterStore({ scope: 'session', storage: backend });
  page1.save({ keyword: '耳机', category: 'audio' });
  const page2 = createFilterStore({ scope: 'session', storage: backend }); // 转屏重建
  const loaded = page2.load();
  assert.equal(loaded.found, true);
  assert.equal(loaded.filters.keyword, '耳机');
  assert.equal(loaded.filters.category, 'audio');
});

test('跨会话保留时冷启动还能读到（local 作用域）', () => {
  const backend = createMemoryStorage();
  createFilterStore({ scope: 'local', storage: backend }).save({ sortBy: 'price' });
  const nextLaunch = createFilterStore({ scope: 'local', storage: backend });
  assert.equal(nextLaunch.load().filters.sortBy, 'price');
});

test('内存作用域模拟不了跨页面保留（说明为什么不用内存）', () => {
  const page1 = createFilterStore({ scope: 'memory' });
  page1.save({ keyword: 'x' });
  const page2 = createFilterStore({ scope: 'memory' }); // 重建 = 新 Map
  assert.equal(page2.load().found, false);
});

test('update 合并而不是覆盖', () => {
  const store = createFilterStore({ scope: 'memory' });
  store.save({ category: 'audio', sortBy: 'sales' });
  store.update({ sortBy: 'price' });
  const f = store.load().filters;
  assert.equal(f.category, 'audio');
  assert.equal(f.sortBy, 'price');
});

test('损坏的 JSON 不抛错，标记 corrupt', () => {
  const backend = createMemoryStorage();
  backend.setItem(createFilterStore({ scope: 'memory' }).key, '{oops');
  const r = createFilterStore({ scope: 'session', storage: backend }).load();
  assert.equal(r.found, true);
  assert.equal(r.corrupt, true);
  assert.equal(r.filters, null);
});

test('clear 后读不到', () => {
  const store = createFilterStore({ scope: 'memory' });
  store.save({ a: 1 });
  store.clear();
  assert.equal(store.load().found, false);
});

test('非内存作用域缺 storage 时降级为内存并标记 degraded', () => {
  const store = createFilterStore({ scope: 'session' });
  assert.equal(store.degraded, true);
  store.save({ a: 1 });
  assert.equal(store.load().filters.a, 1);
});

test('非法作用域抛错', () => {
  assert.throws(() => createFilterStore({ scope: 'nope' }), /bad scope/);
});

test('同一份筛选条件序列化两次逐字节一致（与键序无关）', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
  assert.equal(stableStringify({ a: [3, { d: 1, c: 2 }] }), '{"a":[3,{"c":2,"d":1}]}');
  assert.equal(stableStringify({ a: undefined, b: null }), '{"a":null,"b":null}');
});

// ---------------------------------------------------------------------------
// 两种对照布局与反例
// ---------------------------------------------------------------------------

test('固定列数：宽屏右侧空一大块', () => {
  const c = compareLayouts(1440, { fixedCount: 2 });
  assert.equal(c.fixed.count, 2);
  assert.ok(c.fixed.wasted > 400, `固定两列应留下大片空白，实测 ${c.fixed.wasted}`);
  assert.equal(c.adaptive.count, 5);
  assert.equal(c.adaptive.wasted, 0);
});

test('固定列数：窄屏两列挤到读不清', () => {
  const c = compareLayouts(390, { fixedCount: 2 });
  assert.equal(c.fixed.fit, 'tooNarrow');
  assert.equal(c.adaptive.count, 1);
  assert.equal(c.adaptive.fit, 'ok');
});

test('挂载时只算一次列数的反例：之后尺寸变化全部 stale', () => {
  const m = createMountOnlyLayout(390);
  assert.equal(m.count, 1);
  for (const w of [507, 834, 1194]) {
    const r = m.observe(w);
    assert.equal(r.stale, true);
    assert.equal(r.count, 1, `宽度变成 ${w} 后仍停在挂载时的列数`);
  }
});

test('自适应网格：列宽不超过上限、不产生负宽度', () => {
  const c = compareLayouts(0, { fixedCount: 2 });
  assert.equal(c.adaptive.columnWidth, 0);
  const narrow = compareLayouts(10, { fixedCount: 2 });
  assert.equal(narrow.adaptive.count, 1);
  assert.ok(narrow.adaptive.columnWidth >= 0);
});

// ---- 第二遍复核补的护栏 ----
test('未挂载就 observe/flush 直接拒绝，而不是按未初始化的 0 列算', () => {
  const grid = createResponsiveColumns();
  assert.equal(grid.observe({ width: 900, at: 1 }).reason, 'not_attached');
  assert.equal(grid.flush(2).reason, 'not_attached');
});

test('settleMs=0 时 observe 仍只登记，flush 立即提交', () => {
  const grid = createResponsiveColumns({ settleMs: 0, maxWaitMs: 0, now: () => 0 });
  grid.attach(600, 0);
  assert.equal(grid.observe({ width: 1200, at: 10 }).settled, false);
  const f = grid.flush(10);
  assert.equal(f.settled, true);
  assert.equal(f.count, 4);
});

test('配置非法抛错：滞回为负、maxWait 小于 settle', () => {
  assert.throws(() => createResponsiveColumns({ hysteresisPx: -1 }), /bad hysteresisPx/);
  assert.throws(() => createResponsiveColumns({ settleMs: 100, maxWaitMs: 50 }), /bad settle\/maxWait/);
  assert.throws(() => nextColumnCount(100, 1, { hysteresisPx: -1 }), /bad hysteresisPx/);
});

test('场景的 resize-only 步骤确实只有 resize', () => {
  const ids = SCENARIO_SIZES.filter((s) => s.source === 'resize').map((s) => s.id);
  assert.deepEqual(SCENARIO_RESIZE_ONLY_STEPS, ids);
  assert.ok(SCENARIO_RESIZE_ONLY_STEPS.includes('tablet-split-half'));
});

test('场景静态列数与公式一致，边界拖拽有确定性重放', () => {
  for (const row of SCENARIO_STATIC_COUNTS) {
    assert.equal(row.staticCount, columnsForWidth(row.width));
  }
  assert.ok(BOUNDARY_DRAG.withoutHysteresis.flips >= 2);
  assert.equal(BOUNDARY_DRAG.withHysteresis.flips, 0);
  assert.equal(BOUNDARY_DRAG.replayFinalCount, BOUNDARY_DRAG.withHysteresis.sequence.at(-1));
});
