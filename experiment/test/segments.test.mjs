
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NARROW_WIDTH_THRESHOLD,
  widthSegment,
  analyzeSegment,
  decomposeGap,
  relativeDeclineBySegment,
  aggregateByWidthSegment,
} from '../src/segments.mjs';
import { DEVICE_MODELS, SEGMENT_ROWS } from '../src/canonical.mjs';

test('360 是分段阈值：小于 360 窄屏，等于 360 算宽屏', () => {
  assert.equal(widthSegment(359), 'narrow');
  assert.equal(widthSegment(360), 'wide');
  assert.equal(widthSegment(414), 'wide');
  assert.equal(widthSegment(0), 'unknown');
  assert.equal(NARROW_WIDTH_THRESHOLD, 360);
});

test('宽屏段：两组持平，段差与相对降幅都是 0', () => {
  const wide = analyzeSegment(SEGMENT_ROWS[0]);
  assert.equal(wide.segment, 'wide');
  assert.equal(wide.gapPp, 0);
  assert.equal(wide.relativeDeclinePct, 0);
  assert.equal(wide.aRate, wide.bRate);
});

test('窄屏段：-3.9pp 绝对差、-13% 相对降幅（题目两个 -13 的正式口径）', () => {
  const narrow = analyzeSegment(SEGMENT_ROWS[1]);
  assert.equal(narrow.segment, 'narrow');
  assert.ok(Math.abs(narrow.gapPp - -3.9) < 1e-12);
  assert.ok(Math.abs(narrow.relativeDeclinePct - -13) < 1e-12);
});

test('总差拆成两个贡献：宽屏 0、窄屏 -1.2，合计正好是头条 -1.2', () => {
  const d = decomposeGap(SEGMENT_ROWS);
  assert.ok(Math.abs(d.overallGapPp - -1.2) < 1e-9);
  assert.ok(d.maxReconcileErrorPp < 1e-9);
  const by = Object.fromEntries(d.contributions.map((c) => [c.segment, c]));
  assert.equal(by.wide.contributionPp, 0);
  assert.ok(Math.abs(by.narrow.contributionPp - -1.2) < 1e-9);
  assert.ok(Math.abs(by.narrow.weight - 4000 / 13000) < 1e-12);
  const rel = relativeDeclineBySegment(SEGMENT_ROWS);
  assert.equal(rel.wide, 0);
  assert.ok(Math.abs(rel.narrow - -13) < 1e-9);
});

test('机型明细按宽度聚合后与段表完全一致', () => {
  const agg = aggregateByWidthSegment(DEVICE_MODELS);
  const wide = agg.find((g) => g.segment === 'wide');
  const narrow = agg.find((g) => g.segment === 'narrow');
  assert.equal(wide.aUsers, 9000);
  assert.equal(wide.aRetained, 3780);
  assert.equal(wide.bUsers, 9000);
  assert.equal(wide.bRetained, 3780);
  assert.equal(narrow.aUsers, 4000);
  assert.equal(narrow.aRetained, 1200);
  assert.equal(narrow.bUsers, 4000);
  assert.equal(narrow.bRetained, 1044);
  // 窄屏机型格宽全部不到 30；宽屏全部 >= 45
  assert.ok(narrow.cellWidthMax < 30);
  assert.ok(wide.cellWidthMin >= 36);
});

test('非平衡段占比下分解仍满足恒等式（段内 + 结构 = 总差）', () => {
  const rows = [
    { segment: 'wide', aUsers: 8000, aRetained: 3360, bUsers: 9000, bRetained: 3780 },
    { segment: 'narrow', aUsers: 2000, aRetained: 600, bUsers: 1000, bRetained: 261 },
  ];
  const d = decomposeGap(rows);
  assert.ok(d.maxReconcileErrorPp < 1e-9);
  assert.ok(Math.abs(d.withinContributionPp + d.mixContributionPp - d.overallGapPp) < 1e-9);
});
