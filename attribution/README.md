# attribution —— 延迟深度链接归因（设备指纹 + 时间门限 + 最后点击）

对应业务反馈：广告链接是网页 → 跳应用商店 → 安装打开后应用里没有任何渠道参数
（商店不透传），投放后台记 800 个新用户、我方后台只记约 300。本模块实现并
**用确定性仿真验证**了完整的待匹配归因方案，三个结论（指纹组成、P90 时间阈值、
重复点击规则）都由代码从固定种子的观测数据算出，不写死魔数。

## 规则条文（与 `src/engine.mjs`、`REPORT.md` 一一对应）

- **R1 指纹相等**：待匹配点击与首次打开安装的四元组键完全相等。
  组成与规范化见 `src/fingerprint.mjs`：
  `机型(精确型号代码) + 系统版本(族/主.次) + 屏幕(物理分辨率 宽x高) + IP 段(/24)`。
- **R2 时间门限**：`gap = install.ts - click.ts` 必须满足
  `-5s ≤ gap ≤ thresholdMs`；`thresholdMs = P90(正常点击→安装间隔分布)`
  （Type-7 线性插值，`src/stats.mjs`）。超过 P90 的候选直接不匹配。
- **R3 最后一次点击归因**：通过 R1+R2 的候选按 `(clickTs 降序, clickId 升序)`
  排序，取第一条；每个安装至多一个渠道；多条候选不重复计归因。
- **R4 保守优先**：无候选 → `unmatched`（漏匹配），不猜渠道。误伤（把别人的
  渠道算到本安装）比漏匹配更糟。

## 文件

| 文件 | 职责 |
| --- | --- |
| `src/rng.mjs` | mulberry32 固定种子随机、加权抽样、对数正态耗时 |
| `src/stats.mjs` | P90 等分位数（Type-7）、均值、相对偏差 |
| `src/fingerprint.mjs` | 四元组规范化、指纹键、FNV、碰撞统计 |
| `src/engine.mjs` | `matchInstall` / `attributeEvents` 纯引擎、旧基线、幂等存储 |
| `src/methods.mjs` | 系统来源归因、覆盖率/准确率、排序选型、权重敏感性 |
| `src/simulate.mjs` | 确定性世界生成（800 投放安装 + 160 自然量 + 120 只点击）与潜真值 |
| `bench/benchmark.mjs` | 三种子测算、17 项硬自检、结果对象 |
| `bench/run-attribution-bench.mjs` | CLI：写 `artifacts/attribution-results.json` |
| `test/*.test.mjs` | 56 个自检（规则边界、口径、确定性、结论锁定） |

## 用法

```bash
# 全部自检（仓库根目录）
node --test

# 跑归因基准：生成 artifacts/attribution-results.json 并执行硬自检
node attribution/bench/run-attribution-bench.mjs

# 一键验证（测试 + 基准 + 产物字节级重放一致）
bash verify.sh
```

作为库使用：

```js
import { generateWorld } from './attribution/src/simulate.mjs';
import { percentile } from './attribution/src/stats.mjs';
import { attributeEvents } from './attribution/src/engine.mjs';

const world = generateWorld({ seed: 20261203 });
const threshold = percentile(world.truthLinks.map(t => t.gapMs), 0.9);
const { assignments } = attributeEvents(world, { thresholdMs: threshold, ipPrefix: 24 });
```

## 主种子结论（seed 20261203，完整数据见 `artifacts/attribution-results.json`）

- 时间阈值 **P90 = 25.97 分钟**（1,558,238 ms；三种子 25.46–26.69，最大漂移 2.8%）。
- 指纹方案（/24 + 门限 + 最后点击）：覆盖率 **83.4%**（667/800），
  准确率 **97.6%**（651/667 正确，16 错配）。
- 系统来源参数：覆盖率 **40.1%**（321/800 ≈ 后台「三百」），准确率 **100%**。
- 排序选型：**指纹延迟深链**胜出（权重 0.3–0.7 区间与三个种子均不变）。
- 同批事件重放两次：归因结果哈希 `b1a0dedd…22b8e2` 完全一致；
  打乱输入顺序、事件重复投递结果也不变。
