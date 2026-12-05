#!/usr/bin/env node
// 响应式列表列数三结论的可复现报告：
//   node orientation/bench/responsive-report.mjs
// 打印三个交付数字、设备尺寸序列的列数、边界拖拽的跳变对比与确定性自检；
// 末尾断言全部成立，失败时以非零退出码结束。

import assert from 'node:assert/strict';
import {
  MIN_COLUMN_WIDTH_PX,
  TYPICAL_DRAG_SPEED_PX_PER_S,
  SETTLE_INTERVAL_MS,
  HYSTERESIS_PX,
  SIZE_EVENT_TYPES,
  columnsForWidth,
  columnThresholds,
  replaySizeSequence,
} from '../src/responsive.mjs';
import {
  CONCLUSIONS,
  SCENARIO_SIZES,
  SCENARIO_STATIC_COUNTS,
  SCENARIO_RESIZE_ONLY_STEPS,
  BOUNDARY_DRAG,
  layoutComparisonReport,
  filterPersistenceReport,
} from '../src/layout-scenario.mjs';

const line = (s = '') => console.log(s);
const row = (k, v) => console.log(`  ${k.padEnd(24)} ${v}`);

line('================ 响应式列表列数 · 三结论报告 ================');
line();
line('结论 1 · 监听的维度（尺寸 + 方向都挂，判定量取容器实际宽度）');
row('监听事件', SIZE_EVENT_TYPES.join(', '));
row('列数公式', 'columns = max(1, floor(容器宽度 / 280))');
row('单列最小宽度', `${MIN_COLUMN_WIDTH_PX}px（±20% 带 ${CONCLUSIONS.listening.toleranceBand.join(' ~ ')}）`);
row('只有 resize、没有方向变化的步骤', SCENARIO_RESIZE_ONLY_STEPS.join(', '));
line('  设备尺寸序列：');
for (const s of SCENARIO_STATIC_COUNTS) {
  console.log(`    ${s.id.padEnd(20)} width=${String(s.width).padStart(4)}  `
    + `source=${s.source.padEnd(18)} -> ${s.staticCount} 列`);
}
line();

line('结论 2 · 断点的滞回区间（进入宽、退出窄，差值由拖拽速度定）');
row('常见拖拽速度', `${TYPICAL_DRAG_SPEED_PX_PER_S} px/s`);
row('沉降间隔', `${SETTLE_INTERVAL_MS} ms`);
row('滞回区间', `${HYSTERESIS_PX}px（±20% 带 ${CONCLUSIONS.hysteresis.toleranceBand.join(' ~ ')}）`);
row('三列阈值', `进入 ≥ ${columnThresholds(3).enterAt}，退出 < ${columnThresholds(3).exitBelow}`);
row('边界拖拽采样', `${BOUNDARY_DRAG.sampleCount} 个（400 px/s，每 16ms 一个）`);
row('无滞回跳变次数', `${BOUNDARY_DRAG.withoutHysteresis.flips}（序列 ${BOUNDARY_DRAG.withoutHysteresis.sequence.join('')}）`);
row('有滞回跳变次数', `${BOUNDARY_DRAG.withHysteresis.flips}（序列 ${BOUNDARY_DRAG.withHysteresis.sequence.join('')}）`);
line('  两种布局对照：');
for (const r of layoutComparisonReport()) {
  console.log(`    ${r.id.padEnd(20)} width=${String(r.width).padStart(4)}  `
    + `固定两列=${r.fixed.count}列/${r.fixed.columnWidth}px${r.fixed.fit === 'tooNarrow' ? '(挤)' : ''}`
    + `${r.fixed.wasted ? `(右空 ${r.fixed.wasted}px)` : ''}  `
    + `自适应=${r.adaptive.count}列/${r.adaptive.columnWidth}px`
    + ` 挂载时只算一次=${r.mountOnly.count}列`);
}
line();

line('结论 3 · 状态的存放位置（页面之外，作用域按是否跨会话定）');
const p = filterPersistenceReport();
row('默认作用域', `${p.scopeWithoutCrossSession}（不跨会话）`);
row('跨会话作用域', `${p.scopeWithCrossSession}（需要跨会话）`);
row('转屏/页面重建后', `仍在：${JSON.stringify(p.session.filters)}`);
row('冷启动后', `仍在：${p.local.survivesColdStart}`);
row('序列化稳定性', `${p.stableSerialization}（同一份条件两次逐字节一致）`);
line();

line('确定性自检（同一串尺寸变化重放两次）');
const seq = SCENARIO_SIZES.map((s, i) => ({ at: i * 100, width: s.width, type: s.source }));
const a = replaySizeSequence(seq, { settleMs: 0, maxWaitMs: 0 });
const b = replaySizeSequence(seq, { settleMs: 0, maxWaitMs: 0 });
row('两次重放一致', `${JSON.stringify(a) === JSON.stringify(b)}`);
row('列数序列', a.counts.join(' → '));
row('最终列数', `${a.finalCount}（宽度 ${a.finalWidth}）`);
line();

// ---------------------------------------------------------------------------
// 末尾硬断言
// ---------------------------------------------------------------------------
assert.equal(MIN_COLUMN_WIDTH_PX, 280);
assert.ok(MIN_COLUMN_WIDTH_PX >= 224 && MIN_COLUMN_WIDTH_PX <= 336);

assert.equal(HYSTERESIS_PX, 40);
assert.ok(HYSTERESIS_PX >= 32 && HYSTERESIS_PX <= 48);
assert.deepEqual(columnThresholds(3), { base: 840, enterAt: 860, exitBelow: 820 });
assert.ok(BOUNDARY_DRAG.withoutHysteresis.flips >= 2, '无滞回应在边界来回跳');
assert.equal(BOUNDARY_DRAG.withHysteresis.flips, 0, '滞回带内不应切换');

assert.ok(SIZE_EVENT_TYPES.includes('resize'));
assert.ok(SIZE_EVENT_TYPES.includes('orientationchange'));
assert.ok(SCENARIO_RESIZE_ONLY_STEPS.length >= 2, '序列里要有只有 resize 的分屏步骤');
assert.equal(columnsForWidth(507), 1); // 分屏宽度
assert.equal(columnsForWidth(1194), 4); // 平板横屏

assert.equal(p.scopeWithoutCrossSession, 'session');
assert.equal(p.scopeWithCrossSession, 'local');
assert.equal(p.session.survivesPageRebuild, true);
assert.equal(p.stableSerialization, true);

assert.ok(JSON.stringify(a) === JSON.stringify(b));
assert.equal(CONCLUSIONS.listening.formula, 'columns = max(1, floor(containerWidth / minColumnWidth))');

console.log('✅ responsive-report 全部断言通过');
