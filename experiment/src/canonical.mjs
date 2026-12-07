
// 复盘的 canonical 数据：把题目里出现的每一个数都落到一份可重放的数据集上。
//
// 数字之间是互相咬合的，不是各写各的：
//   设备报表（旧口径，按设备哈希分流、按设备计数）
//     A 组：宽屏 9000 台留存 3780（42.0%）+ 窄屏 4000 台留存 1200（30.0%）
//           合计 13000 台 / 4980 留存 = 38.3077%
//     B 组：宽屏 9000 台留存 3780（42.0%）+ 窄屏 4000 台留存 1044（26.1%）
//           合计 13000 台 / 4824 留存 = 37.1077%
//     -> 总差 (4824-4980)/13000 = -1.2pp（题目头条数字）
//     -> 宽屏段差 0；窄屏段差 -3.9pp，相对降幅 -3.9/30.0 = -13%（题目两个“零和负十三”）
//     -> 加权贡献：宽屏 0.6923*0 = 0；窄屏 0.3077*(-3.9) = -1.2pp，恰好拆回总差
//   按人重算（账号哈希 + 去重）
//     A 10000 账号留存 4000（40.0%）；B 10000 账号留存 3970（39.7%）
//     -> 差 -0.3pp，z≈-0.43，95% 区间跨 0，噪声范围
//   账号-设备结构
//     20000 账号，30% 打通（6000 个双设备），设备 26000 = 1.3 × 账号
//   渲染度量
//     窄屏机型实测格宽 24/26/28/29px（都不到 30）；10px 字号、最少 2 个中文字，
//     事件条最小宽 26px；28px 格可用 24px，ratio=0.923<1 -> 圆点。

import { DEFAULT_CELL_METRICS } from '../../calendar/src/cell-render.mjs'

export const STORY_NUMBERS = Object.freeze({
  overallGapPpDevice: -1.2, // B 组次日留存比 A 组低 1.2 个百分点
  narrowWidthThreshold: 360, // 屏幕宽度小于 360 的机型
  narrowCellMaxPx: 30, // 窄屏月视图每格不到 30 像素
  minChineseChars: 2, // 事件条最少两个中文字
  linkedAccountShare: 0.3, // 账号打通的用户占三成
  deviceSampleInflation: 0.3, // 按设备统计的样本量比按人多三成
  personGapPp: -0.3, // 按人重算后差异缩到 0.3 个百分点
  relativeDeclinePct: Object.freeze({ wide: 0, narrow: -13 }), // 相对降幅：宽屏 0、窄屏 -13
})

// 机型明细：screenWidth 是屏幕宽度，cellWidth 是月视图每格实测宽度（px）。
// 各行按段求和必须正好等于下面的 SEGMENT_ROWS（测试里会校验）。
export const DEVICE_MODELS = Object.freeze([
  // 宽屏（>=360）：两组完全持平（留存率都是 42.0%），格宽都放得下事件条
  { model: 'WidePhone-414', screenWidth: 414, cellWidth: 52, segment: 'wide', aUsers: 4000, aRetained: 1680, bUsers: 4000, bRetained: 1680 },
  { model: 'WidePhone-390', screenWidth: 390, cellWidth: 49, segment: 'wide', aUsers: 3000, aRetained: 1260, bUsers: 3000, bRetained: 1260 },
  { model: 'WideEdge-360', screenWidth: 360, cellWidth: 45, segment: 'wide', aUsers: 2000, aRetained: 840, bUsers: 2000, bRetained: 840 },
  // 窄屏（<360）：格宽全部不到 30，差异集中在这里；A 段留存 30.0%，B 段 26.1%
  { model: 'NarrowPhone-320', screenWidth: 320, cellWidth: 28, segment: 'narrow', aUsers: 2000, aRetained: 600, bUsers: 2000, bRetained: 522 },
  { model: 'NarrowPhone-300', screenWidth: 300, cellWidth: 26, segment: 'narrow', aUsers: 1000, aRetained: 300, bUsers: 1000, bRetained: 261 },
  { model: 'NarrowPhone-359', screenWidth: 359, cellWidth: 29, segment: 'narrow', aUsers: 1000, aRetained: 300, bUsers: 1000, bRetained: 261 },
])

// 段聚合行（decomposeGap / compareRetention 直接消费）
export const SEGMENT_ROWS = Object.freeze([
  { segment: 'wide', screenWidth: 388, cellWidth: 49, aUsers: 9000, aRetained: 3780, bUsers: 9000, bRetained: 3780 },
  { segment: 'narrow', screenWidth: 320, cellWidth: 28, aUsers: 4000, aRetained: 1200, bUsers: 4000, bRetained: 1044 },
])

// 旧设备口径报表的两组 totals
export const DEVICE_REPORT = Object.freeze({
  basis: 'device-hash',
  control: { users: 13000, retained: 4980 }, // A
  treatment: { users: 13000, retained: 4824 }, // B
})

// 按账号重算后的口径
export const ACCOUNT_REPORT = Object.freeze({
  basis: 'account-hash',
  control: { users: 10000, retained: 4000 }, // A 账号
  treatment: { users: 10000, retained: 3970 }, // B 账号
})

// 渲染判定的 canonical 格宽扫描（含题目里“不到 30”的代表值与 30 临界点）
export const CELL_WIDTH_CASES = Object.freeze([24, 26, 28, 29, 30, 32, 45, 49, 52, 64])

export const RENDER_METRICS = DEFAULT_CELL_METRICS

// 最终结论的标准措辞，测试与报告共用
export const CONCLUSION_COPY = Object.freeze({
  headline: '头条 -1.2pp 不是新布局对全量用户的负面影响：差异全部来自 <360 窄屏的日历事件条裁剪，叠加设备口径把样本算大、置信区间算窄。',
  rootCause: '窄屏月格 <30px，事件条最小宽度（2 个中文字 + 内边距 = 26px@10px）放不下 28px 格的可用宽度 24px，事件条被裁剪，用户看到空月份误以为未同步而退出。',
  measurement: '设备哈希分流使 30% 打通账号的多台设备被重复计入（设备数=账号数×1.3），并可能跨组；按账号重算后总差仅 -0.3pp，95% 区间跨 0，属于噪声。',
  productFix: '渲染前用 ratio=格子可用宽度/事件条最小宽度 判断，ratio<1 改圆点；事件条最小宽度按最少 2 个中文字定出，标签按可放字数截断。',
  experimentFix: '分流与计数改用数据库唯一的 accountId；设备方案零查询但重复计入，账号方案多一次可缓存的账号查询但单位精确；推荐账号口径为目标、混合口径为迁移路径。',
  risk: '设备分流的隐含假设是“设备标识≈人”。账号打通之后该依据失效；若账号映射/打通数据不可信，整套实验结论必须按账号口径重来。',
})
