// 窄屏格子容量判定的标定脚本：扫描格宽，输出 ratio 与模式，
// 并对复盘里的机型表逐台判定。运行：node calendar/bench/run-cell-fit.mjs
// 结果写入 calendar/bench/cell-fit-results.json，测试不依赖该文件。
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CELL_METRICS,
  decideCellRender,
  fitLabel,
  planMonth,
} from '../src/cell-render.mjs';
import { DEVICE_MODELS } from '../../experiment/src/canonical.mjs';

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(here, { recursive: true });

const metrics = DEFAULT_CELL_METRICS;
const minBarWidth = 2 * metrics.fontSize * metrics.cjkRatio + metrics.barPaddingX * 2;

// 1) 格宽扫描：18..72px，每 1px 一档
const sweep = [];
for (let width = 18; width <= 72; width++) {
  const d = decideCellRender(width, metrics);
  sweep.push({
    cellWidth: width,
    availableWidth: Number(d.availableWidth.toFixed(2)),
    ratio: Number(d.ratio.toFixed(4)),
    maxCjkChars: d.maxCjkChars,
    mode: d.mode,
  });
}

// 2) 临界点：第一个从 dot 翻成 bar 的格宽
const boundary = sweep.find((s) => s.mode === 'bar');

// 3) 复盘机型表逐台判定（canonical 数据来自 experiment 模块，保证两边数字一致）
const models = DEVICE_MODELS.map((m) => {
  const d = decideCellRender(m.cellWidth, metrics);
  return {
    model: m.model,
    screenWidth: m.screenWidth,
    segment: m.segment,
    cellWidth: m.cellWidth,
    ratio: Number(d.ratio.toFixed(4)),
    maxCjkChars: d.maxCjkChars,
    mode: d.mode,
    decisionReason: d.reason,
  };
});

// 4) 标签截断示例：28px 圆点格不画条；40px 格画条并截断长标题
const labelDemo = [
  { cellWidth: 28, title: '产品评审会', plan: planMonth({ year: 2026, month: 1, events: [{ id: 'e1', title: '产品评审会', start: Date.UTC(2026, 0, 5), end: Date.UTC(2026, 0, 5, 1) }], cellWidth: 28, metrics }).find((c) => c.day === 5).plan },
  { cellWidth: 40, title: '一个很长很长的产品评审会议标题', plan: planMonth({ year: 2026, month: 1, events: [{ id: 'e1', title: '一个很长很长的产品评审会议标题', start: Date.UTC(2026, 0, 5), end: Date.UTC(2026, 0, 5, 1) }], cellWidth: 40, metrics, maxBars: 1 }).find((c) => c.day === 5).plan },
].map((x) => ({
  cellWidth: x.cellWidth,
  title: x.title,
  mode: x.plan.mode,
  firstItem: x.plan.items[0] ?? null,
}));

// 5) 直接验证题目规则的三个锚点
const anchors = {
  narrowCell28: decideCellRender(28, metrics),
  boundary30: decideCellRender(30, metrics),
  wideCell64: decideCellRender(64, metrics),
};

const result = {
  generatedBy: 'calendar/bench/run-cell-fit.mjs',
  rule: 'ratio = cellAvailableWidth / eventBarMinWidth; ratio < 1 -> dot, else bar',
  metrics,
  eventBarMinWidth: minBarWidth,
  sweep,
  firstBarWidth: boundary ? boundary.cellWidth : null,
  models,
  labelDemo,
  anchors: {
    narrowCell28: { mode: anchors.narrowCell28.mode, ratio: Number(anchors.narrowCell28.ratio.toFixed(4)), maxCjkChars: anchors.narrowCell28.maxCjkChars },
    boundary30: { mode: anchors.boundary30.mode, ratio: anchors.boundary30.ratio, maxCjkChars: anchors.boundary30.maxCjkChars },
    wideCell64: { mode: anchors.wideCell64.mode, ratio: Number(anchors.wideCell64.ratio.toFixed(4)), maxCjkChars: anchors.wideCell64.maxCjkChars },
  },
  storyAssertions: {
    allNarrowModelsDot: models.filter((m) => m.segment === 'narrow').every((m) => m.mode === 'dot'),
    allWideModelsBar: models.filter((m) => m.segment === 'wide').every((m) => m.mode === 'bar'),
    narrowCellsUnder30: models.filter((m) => m.segment === 'narrow').every((m) => m.cellWidth < 30),
    ratio28LessThanOne: anchors.narrowCell28.ratio < 1,
    ratio30EqualsOne: anchors.boundary30.ratio === 1,
  },
};

writeFileSync(join(here, 'cell-fit-results.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
console.log(`[cell-fit] minBarWidth=${minBarWidth}px, first bar cell width=${result.firstBarWidth}px`);
console.log('[cell-fit] model decisions:');
for (const m of models) console.log(`  ${m.model.padEnd(16)} screen=${m.screenWidth} cell=${m.cellWidth} ratio=${m.ratio} -> ${m.mode}`);
console.log('[cell-fit] story assertions:', JSON.stringify(result.storyAssertions, null, 0));
// 截断函数顺带自检一个示例宽度
const fitted = fitLabel('产品评审会', 30, metrics);
console.log(`[cell-fit] fitLabel('产品评审会', 30px) -> "${fitted.text}" width=${fitted.width.toFixed(1)}`);
