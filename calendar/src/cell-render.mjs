
// 窄屏月视图：渲染前的格子容量判定与事件条/圆点降级
//
// 复盘里的那条因果链：屏幕宽度 < 360 的机型，月视图每格实测不到 30px，
// 日期和事件条放不下，事件条被直接裁掉，用户看到一个“没有任何事件”的月份，
// 以为日历没同步就退出了。这不是布局本身输，是窄屏格子的容量问题。
//
// 修复规则（渲染前判断，不能等裁剪发生）：
//   ratio = 格子可用宽度 / 一个事件条的最小宽度
//   ratio < 1  -> 事件条连最少的两个中文字都放不下，改用圆点表示
//   ratio >= 1 -> 照常画事件条，文字按可放字数截断
// 事件条最小宽度由“最少两个中文字”定出：
//   minBarWidth = minCjkChars * 中文字推进宽度 + 事件条左右内边距
// 比值等价于“这个事件条最多能放几个中文字 / 最少需要几个”。

import { monthGrid, eventsOn } from './calendar.mjs'

// 一套偏紧凑的月视图排版度量；字号 10px 是窄屏日历事件条的常见取值
export const DEFAULT_CELL_METRICS = Object.freeze({
  fontSize: 10, // 事件条字号，px
  cjkRatio: 1, // 中文字推进宽度 = fontSize * cjkRatio（方块字约等于 1em）
  latinRatio: 0.52, // 拉丁字母平均推进宽度
  digitRatio: 0.56, // 数字推进宽度
  spaceRatio: 0.28, // 空格推进宽度
  cellPaddingX: 2, // 格子自身左右内边距，各 2px
  barPaddingX: 3, // 事件条自身左右内边距，各 3px
  minCjkChars: 2, // 事件条最少要放两个中文字
  reservedWidth: 0, // 与日期号同行时给日期预留的宽度
})

// CJK 与全角标点按全宽字处理
const CJK_RANGES = [
  [0x1100, 0x115f], // 谚文 Jamo
  [0x2014, 0x2027], // 中文常用标点（破折号、省略号、间隔号等）按全宽
  [0x2e80, 0x303e], // CJK 部首、假名、CJK 符号标点
  [0x3041, 0x33ff], // 假名、CJK 兼容、全角符号
  [0x3400, 0x4dbf], // 扩展 A
  [0x4e00, 0x9fff], // 基本汉字
  [0xa000, 0xa4cf], // 彝文
  [0xac00, 0xd7a3], // 谚文音节
  [0xf900, 0xfaff], // 兼容汉字
  [0xfe30, 0xfe4f], // CJK 兼容标点
  [0xff00, 0xffef], // 全角形式
  [0x20000, 0x2fa1f], // 扩展 B 及以后
]

export function isCjkChar(ch) {
  const cp = ch.codePointAt(0) ?? 0
  return CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)
}

// 单个字符的推进宽度（px）。按码位分类，不依赖 DOM 或字体测量
export function charAdvance(ch, metrics = DEFAULT_CELL_METRICS) {
  const m = { ...DEFAULT_CELL_METRICS, ...metrics }
  if (ch === ' ') return m.fontSize * m.spaceRatio
  if (isCjkChar(ch)) return m.fontSize * m.cjkRatio
  if (ch >= '0' && ch <= '9') return m.fontSize * m.digitRatio
  return m.fontSize * m.latinRatio
}

// 一段文本的总推进宽度
export function textWidth(text, metrics = DEFAULT_CELL_METRICS) {
  const s = String(text ?? '')
  let width = 0
  for (const ch of s) width += charAdvance(ch, metrics)
  return width
}

// 格子里真正能给事件条用的宽度
export function cellAvailableWidth(cellWidth, metrics = DEFAULT_CELL_METRICS) {
  const m = { ...DEFAULT_CELL_METRICS, ...metrics }
  if (!(cellWidth > 0)) return 0
  return Math.max(0, cellWidth - m.cellPaddingX * 2 - m.reservedWidth)
}

// 事件条的最小宽度：放下最少数量的中文字，再加事件条自身内边距
export function eventBarMinWidth(metrics = DEFAULT_CELL_METRICS) {
  const m = { ...DEFAULT_CELL_METRICS, ...metrics }
  return m.minCjkChars * m.fontSize * m.cjkRatio + m.barPaddingX * 2
}

// 事件条内容区（扣掉事件条内边距）里最多能放几个中文字
export function maxCjkCharsFit(cellWidth, metrics = DEFAULT_CELL_METRICS) {
  const m = { ...DEFAULT_CELL_METRICS, ...metrics }
  const barOuter = cellAvailableWidth(cellWidth, m)
  const contentWidth = Math.max(0, barOuter - m.barPaddingX * 2)
  const cjkAdvance = m.fontSize * m.cjkRatio
  if (!(cjkAdvance > 0)) return 0
  return Math.floor(contentWidth / cjkAdvance)
}

// 核心判据：可用宽度 / 事件条最小宽度。小于 1 就该退圆点
export function fitRatio(cellWidth, metrics = DEFAULT_CELL_METRICS) {
  const minWidth = eventBarMinWidth(metrics)
  if (!(minWidth > 0)) return 0
  return cellAvailableWidth(cellWidth, metrics) / minWidth
}

// 只回答“要不要用圆点”：ratio < 1
export function shouldUseDotFallback(cellWidth, metrics = DEFAULT_CELL_METRICS) {
  return fitRatio(cellWidth, metrics) < 1
}

// 渲染决策的完整结果，UI 层直接按 mode 选画条还是画点
export function decideCellRender(cellWidth, metrics = DEFAULT_CELL_METRICS) {
  const m = { ...DEFAULT_CELL_METRICS, ...metrics }
  const availableWidth = cellAvailableWidth(cellWidth, m)
  const minBarWidth = eventBarMinWidth(m)
  const ratio = minBarWidth > 0 ? availableWidth / minBarWidth : 0
  const maxCjkChars = maxCjkCharsFit(cellWidth, m)
  const mode = ratio < 1 ? 'dot' : 'bar'
  return {
    mode,
    ratio,
    cellWidth: Number(cellWidth) || 0,
    availableWidth,
    minBarWidth,
    maxCjkChars,
    minCjkChars: m.minCjkChars,
    // 比值口径的另一种写法：能放的中文字数 / 最少需要的字数
    charCapacityRatio: m.minCjkChars > 0 ? maxCjkChars / m.minCjkChars : 0,
    reason:
      mode === 'dot'
        ? `ratio=${ratio.toFixed(3)} < 1：可用宽度 ${availableWidth.toFixed(1)}px 小于事件条最小宽度 ${minBarWidth.toFixed(1)}px（最多放 ${maxCjkChars} 个中文字，少于最少 ${m.minCjkChars} 个），事件条降级为圆点`
        : `ratio=${ratio.toFixed(3)} >= 1：可用宽度 ${availableWidth.toFixed(1)}px 不小于事件条最小宽度 ${minBarWidth.toFixed(1)}px（可放 ${maxCjkChars} 个中文字），保留事件条`,
  }
}

// 把事件标题裁到 maxWidth 以内，超出加省略号；返回最终文案与是否截断
export function fitLabel(text, maxWidth, metrics = DEFAULT_CELL_METRICS, ellipsis = '…') {
  const raw = String(text ?? '')
  if (!(maxWidth > 0)) return { text: '', truncated: raw.length > 0, width: 0, raw }
  if (textWidth(raw, metrics) <= maxWidth) {
    return { text: raw, truncated: false, width: textWidth(raw, metrics), raw }
  }
  const ellipsisWidth = textWidth(ellipsis, metrics)
  let out = ''
  let width = 0
  for (const ch of raw) {
    const next = width + charAdvance(ch, metrics)
    if (next + ellipsisWidth > maxWidth) break
    out += ch
    width = next
  }
  const fitted = out + ellipsis
  return { text: fitted, truncated: true, width: textWidth(fitted, metrics), raw }
}

// 单个事件在格子里的渲染计划
export function planEvent(event, decision, metrics = DEFAULT_CELL_METRICS) {
  if (decision.mode === 'dot') {
    return { kind: 'dot', eventId: event.id, title: event.title ?? event.label ?? '' }
  }
  const m = { ...DEFAULT_CELL_METRICS, ...metrics }
  const contentMax = Math.max(0, decision.availableWidth - m.barPaddingX * 2)
  const label = fitLabel(event.title ?? event.label ?? '', contentMax, m)
  return {
    kind: 'bar',
    eventId: event.id,
    text: label.text,
    rawText: label.raw,
    truncated: label.truncated,
    width: label.width,
  }
}

// 一天格子的渲染计划：窄格全部转圆点；宽格画事件条，超出条数降级成“更多”
export function planDayCell({ events = [], cellWidth, metrics = DEFAULT_CELL_METRICS, maxBars = 3 } = {}) {
  const decision = decideCellRender(cellWidth, metrics)
  if (decision.mode === 'dot') {
    return {
      mode: 'dot',
      decision,
      items: events.map((e) => planEvent(e, decision, metrics)),
      hiddenCount: 0,
    }
  }
  const barEvents = events.slice(0, Math.max(0, maxBars))
  const hiddenCount = Math.max(0, events.length - barEvents.length)
  return {
    mode: 'bar',
    decision,
    items: barEvents.map((e) => planEvent(e, decision, metrics)),
    hiddenCount,
  }
}

// 由屏幕宽度估算月格宽度：月视图 7 列，减去容器左右内边距与列间隙
export function gridCellWidth(screenWidth, { horizontalPadding = 12, columnGap = 0, columns = 7 } = {}) {
  if (!(screenWidth > 0) || columns <= 0) return 0
  const gaps = columnGap * (columns - 1)
  return Math.max(0, (screenWidth - horizontalPadding * 2 - gaps) / columns)
}

// 整月计划：复用 calendar.mjs 的月网格与事件落格规则，逐格出渲染计划。
// cellWidth 可以是数字（整月同宽），也可以传 cellWidthOf(day) 给每格实测宽度。
export function planMonth({ year, month, events = [], weekStart = 0, cellWidth = 0, cellWidthOf = null, metrics = DEFAULT_CELL_METRICS, maxBars = 3 } = {}) {
  const cells = monthGrid(year, month, { weekStart })
  return cells.map((day) => {
    if (day === null) return { day: null, plan: null }
    const width = typeof cellWidthOf === 'function' ? cellWidthOf(day) : cellWidth
    const dayEvents = eventsOn(events, year, month, day)
    return { day, plan: planDayCell({ events: dayEvents, cellWidth: width, metrics, maxBars }) }
  })
}
