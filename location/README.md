# location

定位上报策略：前台按位移阈值触发、后台走系统能力、调参看耗电净收益。`node --test` 跑自检。

## 1. 前台上报阈值（距离触发替代 30s 轮询）

旧策略每 30s 无条件上报，静止不动也在耗电。改成锚点机制：首点必报，之后只有两种情况上报——

- `distance`：与上次上报点的大圆距离（`haversineM`）超过阈值，上报并把锚点移到新位置；
- `heartbeat`：位移不够但超过 `maxGapMs`（默认 5 分钟），保活兜底。

阈值不能拍脑袋，由定位精度的噪声定出（`deriveThresholdM`）：

```
noise = 精度序列的 p75 分位（accuracy 字段，米）   // 分位数比均值抗突发漂移
raw   = clamp(k × noise, 5, 200)，k 默认 2          // 两次定位各自带噪，相对噪声约 sqrt(2)σ
阈值   = 吸附到几何阶梯后的档位
```

- 阈值太小：静止噪声也越阈，等于没省；阈值太大：轨迹失真，配送场景不可用。
- 实测精度下 `noise ≈ 10m → 阈值 = 20m`，静止上报约砍九成（`EMPIRICAL_STATIC_CUT = 0.9`）。
- **误差不超过两成**：阶梯按公比 √2 构造（5, 7, 10, 14, 20, 28 …），对数空间取最近档，任意输入的吸附误差上界约 18%。
- **重放一致性**：阈值只由精度数组决定、状态机只由 `(lat, lng, ts)` 序列驱动，不读墙钟、无随机数；同一条轨迹重放两次，上报次数与原因逐点相同。采样时机不同只是在同一组样本里抽子集，几何阶梯的间距保证子序列的分位抖动不会换档（有测试覆盖）。

## 2. 后台策略（不自行轮询）

系统对后台定位有下限，轮询快于下限（`wouldBeDemoted`，默认 5 分钟）会被直接降级成「显著位置变化」，自己排的轮询没有意义。`selectStrategy` 给出三档：

| 场景 | 策略 | 说明 |
| --- | --- | --- |
| 前台 | `distance` 自轮询 | 配送导航需要时才允许高精度 |
| 后台 + 省电模式关 | `significant-change` | 挂系统能力，不自轮询；粒度约 500m（`SLC_SPACING_M`），轨迹出现折角是已知代价 |
| 后台 + 省电模式开 | `heartbeat`（默认 15 分钟） | 见反例一，位置唤醒不可靠，干脆不做位置唤醒 |

反例一（省电模式）：系统进一步限制后台唤醒，应用以为定位在跑其实没有，轨迹断档。此时位置触发本身不成立，退成心跳并在策略里标记原因 `saver-restricts-wakeups`。

反例二（精度模式）：高精度模式同时拉 GPS/基站/WiFi，耗电是普通模式的三倍（`HIGH_ACCURACY_MULTIPLIER = 3`），旧代码不区分模式等于默认三倍耗电。所有耗电函数都显式接收 `accuracyMode`；后台申请高精度一律驳回并标记 `downgraded`，高精度只留给前台的配送导航。

## 3. 耗电目标的判据（净收益为正才调）

单次定位耗电（`fixEnergyMah`）：

```
E_fix = (启动成本 + 开启时长 × 维持功耗) × 精度模式系数
```

一个时间窗内的总耗电（`planEnergyMah`）：

```
E = 启动次数 × 单次启动成本 + 开启总时长 × 维持功耗
```

频率与耗电**不是线性关系**，因为启动成本远高于维持成本。若请求间隔短于一次会话时长，硬件来不及关断，会话自动合并成一次长会话（`mergeSessions`）——这就是「多个短请求合并成一个长请求更省」的硬件来源。

净收益判据（`netBenefit`）：

```
净收益 = (旧上报数 - 新上报数) × 单次定位耗电 - 额外成本
```

`worthIt` 仅在净收益**严格为正**时成立，持平或为负都不调阈值。

> 经验校准（线下实测字段，不写死在模型里）：30s→60s 约省三成，30s→5min 约省七成。模型本身只保证随间隔单调下降和合并更省，具体比例由机型的启动/维持参数标定。

## 接口一览

- `haversineM(a, b)` — 大圆距离（米）
- `noiseFloorM(samples, { q })` — 精度分位数
- `snapThreshold(rawM)` / `deriveThresholdM(samples, opts)` — 阈值量化与推导
- `createLocationReporter({ thresholdM, maxGapMs })` — 前台上报状态机，`ingest(fix)` 返回 `{ report, reason, movedM }`
- `fixEnergyMah(opts)` / `planEnergyMah(opts)` — 单次/时间窗耗电
- `netBenefit({ oldReports, newReports, fixCostMah, extraCostMah })` — 净收益判据
- `wouldBeDemoted(intervalMs, opts)` / `selectStrategy(opts)` — 后台限制与策略选择
