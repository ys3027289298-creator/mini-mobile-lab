# experiment

A/B 实验复盘与分流口径模块。对应那次“日历新布局次日留存 -1.2pp”的完整复盘：
屏宽拆段定位窄屏裁剪、设备口径 vs 账号口径的样本与置信区间、
设备哈希 vs 账号哈希的成本/准确率对照、可重放的 canonical 场景。

`node --test` 跑自检；`node experiment/bench/run-analysis.mjs` 跑端到端分析、
打印中文报告并写出 `bench/analysis-results.json`（场景校验不过会以退出码 1 失败）。

## 结论（所有数字都由测试锁定）

1. 设备报表头条：B 组次日留存比 A 组低 **1.2pp**（A 38.31% / B 37.11%，
   z=-1.996，p=0.046，95% CI [-2.38, -0.02]）。设备口径下它“刚好显著”，
   这正是最初写出“新布局有负面影响”的原因。
2. 按屏幕宽度 <360 拆段后，差异全部集中在窄屏：

   | 段 | 人数权重 | A 留存 | B 留存 | 绝对差 | 相对降幅 (B-A)/A | 对总差贡献 |
   | --- | --- | --- | --- | --- | --- | --- |
   | wide（≥360） | 0.6923 | 42.0% | 42.0% | 0.00pp | **0** | 0.00pp |
   | narrow（<360） | 0.3077 | 30.0% | 26.1% | -3.90pp | **-13%** | **-1.20pp** |

   两个“零和负十三”就是这里：宽屏相对降幅 0，窄屏相对降幅 -13（百分数口径）。
   加权贡献 0.6923×0 + 0.3077×(-3.9) = -1.2pp，与头条精确闭合（恒等式误差 ~1e-15）。
3. 根因是窄屏日历格 <30px 导致事件条裁剪（见 `../calendar/src/cell-render.mjs`），
   不是布局本身。
4. 分流按设备哈希，而 30% 账号打通（手机+平板）。canonical 世界里
   20000 账号 / 26000 设备（= 账号 × 1.3），按设备计数样本虚增 30%、CI 算窄
   （设备/人口径区间宽比 = √(10000/13000) = 0.877）。真实哈希模拟下
   49.1% 的打通账号被拆到 A/B 两组（独立哈希的理论值 50%），14.7% 的账号跨组。
5. 按账号重算：A 4000/10000=40.0%，B 3970/10000=39.7%，差 **-0.3pp**，
   z=-0.433，p=0.665，95% CI [-1.66, +1.06] 跨过 0 —— 落在样本量支撑的噪声里。
6. 分流依据在账号打通之后失效；该假设不成立时整套实验结论必须按账号口径重来。

## 模块结构

| 文件 | 职责 |
| --- | --- |
| `src/hash.mjs` | FNV-1a + fmix32 雪崩的确定性哈希；`bucketIndex` / `assignGroup` / `assignByDevice` / `assignByAccount`；盐值与 `device:`/`account:` 命名空间隔离 |
| `src/metrics.mjs` | 留存率、pp 差、相对降幅；erf/正态 CDF/逆正态；`compareRetention` 两比例检验（合并 SE 做 z/p，非合并 SE 做 CI）；`verdict` 显著/噪声 |
| `src/segments.mjs` | `widthSegment`（360 阈值）、`analyzeSegment`、`decomposeGap`（段内贡献+结构贡献恒等分解）、`aggregateByWidthSegment`（机型行聚合） |
| `src/population.mjs` | `buildAccountUniverse` 构造 20000 账号/6000 打通/26000 设备的确定性世界；`simulateRouting` 跑 device/account/hybrid 三种分流并统计跨组分裂 |
| `src/routing.mjs` | `routingCost`（额外账号查询数/延迟上界/缓存）、`routingAccuracy`（一致性、分裂率、膨胀、保真度、综合分）、`compareRouting` 对照表与推荐、`routingAssumptionGate` 重来闸门、`ciWidthRatio` |
| `src/canonical.mjs` | 题目全部数字的 canonical 数据集（机型明细、段表、设备报表、账号报表、格宽案例、结论措辞），机型行聚合与段表互相校验 |
| `src/analysis.mjs` | `runExperimentAnalysis()` 一次跑通三条线，返回 JSON 可序列化报告；`formatReport(report)` 中文控制台报告 |
| `bench/run-analysis.mjs` | 标定/复盘脚本，产出 `bench/analysis-results.json` |
| `test/*.test.mjs` | 43 个用例：哈希分布与确定性、统计量数值、拆段恒等式、人口模型与分流模拟、成本准确率对照、端到端场景一致性 |

## 用法

```js
import { runExperimentAnalysis, formatReport } from './experiment/src/analysis.mjs';

const report = runExperimentAnalysis();
console.log(formatReport(report));
console.log(report.conclusion.allChecksPass); // true：12 条故事数字校验全过
```

单独使用某个能力：

```js
import { assignByAccount } from './experiment/src/hash.mjs';
import { compareRetention } from './experiment/src/metrics.mjs';
import { decomposeGap } from './experiment/src/segments.mjs';
import { compareRouting, routingAssumptionGate } from './experiment/src/routing.mjs';
import { buildAccountUniverse, simulateAllStrategies } from './experiment/src/population.mjs';

assignByAccount('acct-000001'); // 同一账号永远同组；同 salt 重放结果不变

compareRetention({ retained: 4000, users: 10000 }, { retained: 3970, users: 10000 });
// { gapPp: -0.3, z: -0.433..., pValue: 0.665..., ciLowPp: -1.657..., ciHighPp: 1.057..., crossesZero: true }

const d = decomposeGap([
  { segment: 'wide',   aUsers: 9000, aRetained: 3780, bUsers: 9000, bRetained: 3780 },
  { segment: 'narrow', aUsers: 4000, aRetained: 1200, bUsers: 4000, bRetained: 1044 },
]);
// d.contributions: wide 贡献 0；narrow 贡献 -1.2；overallGapPp = -1.2
```

## 两条分流路线的成本与准确率（canonical 模拟实测）

| 方案 | 额外账号查询 | 单位一致性 | 账号跨组率 | 样本膨胀 | 准确率分 |
| --- | --- | --- | --- | --- | --- |
| 按设备哈希 | 0 | 85.3% | 14.7%（打通账号中 49.1% 被拆） | +30% | 81.9 |
| 按账号哈希 | 26000（每台设备一次，可缓存/批量） | 100% | 0 | 0 | 100 |
| 混合（账号优先+设备兜底） | 26000（覆盖内同账号口径） | 100% | 0 | 0（分析侧拼接去重） | 100 |

成本口径只计可量化的 `device -> account` 查询次数与串行延迟上界
（默认单次 2ms，`routingCost(..., { accountLookupMs, cacheHitRatio })` 可调）；
准确率分 = 0.6×分组一致性 + 0.4×样本单位保真度，权重显式写在
`routingAccuracy` 里。推荐：**目标架构按账号哈希**（账号标识数据库唯一，
设备标识不是），迁移期用**混合口径**（有映射走账号、未登录/未打通设备兜底，
分析时按账号 stitching）。设备口径的假设闸门在 canonical 数据上判定失效，
因此旧的 -1.2pp 布局结论必须按账号口径重算——重算结果 -0.3pp 为噪声，
真正要修的是窄屏渲染降级。

## 确定性

所有哈希为纯函数（无随机数、无模块级状态），canonical 世界由固定循环构造，
`runExperimentAnalysis()` 两次调用深度相等（有测试锁定）；bench JSON
可随时用同一脚本再生。
