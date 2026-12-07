# calendar

日历模块：月视图网格、周起始、跨月补白、事件落格、冲突识别、ISO 周数，
以及**窄屏月视图的渲染前容量判定与事件条/圆点降级**（`src/cell-render.mjs`）。

`node --test` 跑自检；`node calendar/bench/run-cell-fit.mjs` 跑格宽标定并
写出 `bench/cell-fit-results.json`。

## 背景：复盘里的那条因果链

实验报表上 B 组（新布局）次日留存比 A 组低 1.2 个百分点，最初结论是
“新布局有负面影响”。把实验组按机型屏幕宽度拆开后，差异全部集中在
**屏幕宽度 < 360** 的机型上：宽屏两组持平（相对降幅 0），窄屏相对降幅 -13%。

根因在日历月视图：窄屏机型每格实测不到 30px，日期和事件条放不下，
事件条被直接裁掉。用户看到一个“没有任何事件”的月份，以为日历没同步就退出了。
所以不是布局输，是窄屏格子的容量问题。

## 渲染前判据（`cell-render.mjs`）

裁剪必须在渲染**之前**判断，而不是等 DOM 裁完。判据是题目给的式子：

```
ratio = 格子可用宽度 / 一个事件条的最小宽度
ratio < 1  -> 事件条连最少的两个中文字都放不下，改用圆点表示
ratio >= 1 -> 照常画事件条，文字按可放字数截断
```

事件条最小宽度由“最少两个中文字”定出：

```
minBarWidth = minCjkChars * 中文字推进宽度 + barPaddingX * 2
```

默认度量 `DEFAULT_CELL_METRICS`（10px 字号）：中文字推进 10px、
事件条左右内边距各 3px、格子左右内边距各 2px、最少 2 个中文字，
因此 `minBarWidth = 2*10 + 2*3 = 26px`。

canonical 机型表的判定结果（与 `experiment` 模块共用同一份数据）：

| 机型 | 屏宽 | 格宽 | 可用宽 | ratio | 最多中文字 | 模式 |
| --- | --- | --- | --- | --- | --- | --- |
| WidePhone-414 | 414 | 52 | 48 | 1.846 | 4 | bar |
| WidePhone-390 | 390 | 49 | 45 | 1.731 | 3 | bar |
| WideEdge-360 | 360 | 45 | 41 | 1.577 | 3 | bar |
| NarrowPhone-320 | 320 | 28 | 24 | **0.923** | 1 | **dot** |
| NarrowPhone-300 | 300 | 26 | 22 | **0.846** | 1 | **dot** |
| NarrowPhone-359 | 359 | 29 | 25 | **0.962** | 1 | **dot** |

临界点是格宽 30px：可用 26px，ratio 恰好等于 1，按“小于一才圆点”保留事件条，
此时条内内容区 20px 正好放下两个中文字。字号变大（如 12px）时临界点右移，
判据随度量参数自动变化。

## API

```js
import {
  decideCellRender,          // (cellWidth, metrics?) -> { mode:'bar'|'dot', ratio, ... }
  shouldUseDotFallback,      // (cellWidth, metrics?) -> boolean，即 ratio < 1
  fitRatio,                  // 格子可用宽度 / 事件条最小宽度
  eventBarMinWidth,          // 事件条最小宽度（默认 26px）
  cellAvailableWidth,         // 扣格子内边距与预留宽度后的可用宽
  maxCjkCharsFit,            // 事件条内容区最多能放几个中文字
  textWidth, charAdvance, isCjkChar,  // 不依赖 DOM 的字符宽度计量（CJK 全宽）
  fitLabel,                  // 标题按最大宽度截断加省略号 -> { text, truncated, width }
  planEvent, planDayCell,    // 单事件/单日格子的渲染计划（bar 或 dot 描述符）
  gridCellWidth,             // 由屏幕宽度、内边距、7 列估算格宽
  planMonth,                 // 整月逐格计划，复用 monthGrid/eventsOn
  DEFAULT_CELL_METRICS,
} from './src/cell-render.mjs';
```

`decideCellRender(28)` 返回：

```js
{
  mode: 'dot',
  ratio: 0.9230769230769231,
  availableWidth: 24,
  minBarWidth: 26,
  maxCjkChars: 1,
  minCjkChars: 2,
  charCapacityRatio: 0.5,
  reason: 'ratio=0.923 < 1：……事件条降级为圆点',
}
```

UI 层拿到 `mode` 后：`dot` 模式为每个事件画一个圆点（事件标题保留在计划数据里，
可做 tooltip）；`bar` 模式用 `planEvent` 给出的截断文案画条。
`planMonth({ year, month, events, cellWidth })` 直接对接现有 `monthGrid` /
`eventsOn`，也支持 `cellWidthOf(day)` 传入每格实测宽度（不同机型/横竖屏）。

## 既有函数

- `monthGrid(year, month, { weekStart = 0 })`：月网格，含跨月补白（`null`），长度是 7 的倍数。
- `eventsOn(events, year, month, day)`：事件落格，跨天事件每天都出现。
- `conflicts(events)`：重叠事件，给出 `conflictWith` 列表。
- `isoWeek(date)`：ISO 周数，跨年第一周含当年第一个周四。

## 自检

- `test/calendar.test.mjs`：原有网格/事件/冲突/ISO 周测试。
- `test/cell-render.test.mjs`：15 个用例，锁定上面的 canonical 数字、
  临界点、度量变化、截断、整月计划与确定性。
- `bench/run-cell-fit.mjs`：18–72px 格宽扫描 + 机型表判定，输出
  `bench/cell-fit-results.json`，其中 `storyAssertions` 必须全为 `true`。
