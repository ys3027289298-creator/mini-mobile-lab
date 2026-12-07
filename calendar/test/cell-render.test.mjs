
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CELL_METRICS,
  isCjkChar,
  charAdvance,
  textWidth,
  cellAvailableWidth,
  eventBarMinWidth,
  maxCjkCharsFit,
  fitRatio,
  shouldUseDotFallback,
  decideCellRender,
  fitLabel,
  planEvent,
  planDayCell,
  gridCellWidth,
  planMonth,
} from '../src/cell-render.mjs';

// 复盘里的 canonical 度量：10px 字号、最少两个中文字
const M = DEFAULT_CELL_METRICS;

test('中文字按全宽、拉丁按约半宽计量', () => {
  assert.equal(isCjkChar('日'), true);
  assert.equal(isCjkChar('…'), true); // 全角标点区间
  assert.equal(isCjkChar('A'), false);
  assert.equal(charAdvance('日', M), 10);
  assert.ok(Math.abs(charAdvance('A', M) - 5.2) < 1e-9);
  assert.equal(textWidth('会议', M), 20);
  assert.ok(Math.abs(textWidth('AB', M) - 10.4) < 1e-9);
});

test('事件条最小宽度 = 两个中文字 + 左右内边距', () => {
  assert.equal(eventBarMinWidth(M), 2 * 10 + 3 * 2); // 26px
});

test('格子可用宽度扣掉格子内边距', () => {
  assert.equal(cellAvailableWidth(28, M), 28 - 2 * 2); // 24px
  assert.equal(cellAvailableWidth(0, M), 0);
  assert.equal(cellAvailableWidth(-5, M), 0);
});

test('窄屏实测 28px 格：ratio 小于 1，判定圆点', () => {
  const d = decideCellRender(28, M);
  assert.equal(d.mode, 'dot');
  assert.ok(d.ratio < 1);
  assert.ok(Math.abs(d.ratio - 24 / 26) < 1e-9);
  assert.equal(d.maxCjkChars, 1); // 条内内容区 18px，只够 1 个中文字
  assert.equal(d.minCjkChars, 2);
  assert.equal(shouldUseDotFallback(28, M), true);
});

test('所有“不到 30px”的窄格都走圆点（24/26/29）', () => {
  for (const w of [24, 25, 26, 27, 28, 29]) {
    const d = decideCellRender(w, M);
    assert.equal(d.mode, 'dot', `cellWidth=${w} 应为圆点，ratio=${d.ratio}`);
    assert.ok(d.ratio < 1);
  }
});

test('30px 是临界点：ratio 恰好为 1，按“小于一才圆点”保留事件条', () => {
  const d = decideCellRender(30, M);
  assert.equal(d.ratio, 1);
  assert.equal(d.mode, 'bar');
  assert.equal(d.maxCjkChars, 2); // 内容区 20px，正好两个中文字
});

test('宽屏格子（48/64px）照常画事件条', () => {
  for (const w of [32, 40, 48, 52, 64]) {
    const d = decideCellRender(w, M);
    assert.equal(d.mode, 'bar', `cellWidth=${w} 应为事件条`);
    assert.ok(d.ratio >= 1);
  }
  assert.equal(decideCellRender(48, M).maxCjkChars, 3);
  assert.equal(decideCellRender(64, M).maxCjkChars, 5);
});

test('阈值随度量变化：12px 字号下 30px 格已经不够两个字', () => {
  const bigFont = { ...M, fontSize: 12 };
  const d = decideCellRender(30, bigFont);
  // minBar = 2*12 + 6 = 30；available = 30-4 = 26 -> ratio < 1
  assert.equal(eventBarMinWidth(bigFont), 30);
  assert.equal(d.mode, 'dot');
});

test('fitLabel 放不下时按字数截断并加省略号，且不超宽', () => {
  const label = fitLabel('产品评审会', 18, M); // 内容宽 18px
  assert.equal(label.truncated, true);
  assert.ok(label.text.endsWith('…'));
  assert.ok(label.width <= 18 + 1e-9);
  const full = fitLabel('会议', 100, M);
  assert.equal(full.truncated, false);
  assert.equal(full.text, '会议');
  const empty = fitLabel('', 10, M);
  assert.equal(empty.text, '');
});

test('圆点模式下每个事件产出一个 dot 计划，标题保留在数据里', () => {
  const plan = planDayCell({
    cellWidth: 28,
    metrics: M,
    events: [
      { id: 'e1', title: '产品评审' },
      { id: 'e2', title: '周会' },
    ],
  });
  assert.equal(plan.mode, 'dot');
  assert.equal(plan.items.length, 2);
  assert.deepEqual(plan.items.map((i) => i.kind), ['dot', 'dot']);
  assert.equal(plan.items[0].eventId, 'e1');
});

test('事件条模式下标签被截断到条内容宽度，超出条数计入 hiddenCount', () => {
  const plan = planDayCell({
    cellWidth: 40,
    metrics: M,
    maxBars: 2,
    events: [
      { id: 'e1', title: '一个很长很长的产品评审会议标题' },
      { id: 'e2', title: '周会' },
      { id: 'e3', title: '体检' },
    ],
  });
  assert.equal(plan.mode, 'bar');
  assert.equal(plan.items.length, 2);
  assert.equal(plan.hiddenCount, 1);
  assert.equal(plan.items[0].kind, 'bar');
  assert.equal(plan.items[0].truncated, true);
  // 条内容最大宽 = available(36) - barPadding*2(6) = 30px
  assert.ok(plan.items[0].width <= 30 + 1e-9);
});

test('gridCellWidth 按 7 列和内边距估算', () => {
  assert.ok(Math.abs(gridCellWidth(375, { horizontalPadding: 12 }) - (375 - 24) / 7) < 1e-9);
  assert.equal(gridCellWidth(0), 0);
  assert.ok(gridCellWidth(360, { horizontalPadding: 44 }) < 40);
  assert.ok(Math.abs(gridCellWidth(360, { horizontalPadding: 40 }) - 40) < 1e-9);
});

test('planMonth 复用月网格与事件落格：窄机整月全部圆点', () => {
  const events = [
    { id: 1, start: Date.UTC(2026, 0, 5, 9), end: Date.UTC(2026, 0, 5, 10), title: '评审' },
    { id: 2, start: Date.UTC(2026, 0, 20), end: Date.UTC(2026, 0, 20, 1), title: '出差' },
  ];
  const month = planMonth({ year: 2026, month: 1, events, cellWidth: 28, metrics: M });
  assert.equal(month.length % 7, 0);
  const day5 = month.find((c) => c.day === 5);
  assert.equal(day5.plan.mode, 'dot');
  assert.equal(day5.plan.items.length, 1);
  assert.equal(month.filter((c) => c.plan && c.plan.mode === 'dot').length, month.filter((c) => c.day !== null).length);
  const day20 = month.find((c) => c.day === 20);
  assert.equal(day20.plan.items[0].eventId, 2);
});

test('planMonth 支持每格实测宽度函数：同一天在不同机型宽度下模式不同', () => {
  const events = [{ id: 1, start: Date.UTC(2026, 2, 10), end: Date.UTC(2026, 2, 10, 1), title: '评审' }];
  const narrow = planMonth({ year: 2026, month: 3, events, cellWidthOf: () => 27, metrics: M });
  const wide = planMonth({ year: 2026, month: 3, events, cellWidthOf: () => 56, metrics: M });
  const d = narrow.find((c) => c.day === 10);
  const w = wide.find((c) => c.day === 10);
  assert.equal(d.plan.mode, 'dot');
  assert.equal(w.plan.mode, 'bar');
});

test('决策结果带可读原因，便于报表和埋点直接使用', () => {
  const d = decideCellRender(28, M);
  assert.match(d.reason, /圆点/);
  const b = decideCellRender(64, M);
  assert.match(b.reason, /事件条/);
});
