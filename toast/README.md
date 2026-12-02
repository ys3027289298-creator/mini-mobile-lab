# toast

轻提示（Toast）模块：显示即自动消失、同一时刻只显示一条、有限队列、文案去重、错误打断。

## 反馈问题与修复

用户反馈：弱网下提示条卡在屏幕上不消失；连续操作时多条提示叠在屏幕底部互相遮挡。

根因与修复（对应 `src/toast.mjs`）：

1. **定时器启动时机错误（卡死根因）**：旧实现把自动关闭定时器放在「请求成功」回调里启动。
   请求超时 → 成功回调不执行 → 定时器从未启动 → 提示永久残留。
   修复为**在 `show()` 显示的那一刻启动定时器**，核心不变式：

   ```
   提示存活时间 = 设定的展示时长 duration   // 与请求成功/超时/失败无关
   ```

   管理器不接收请求对象或回调，网络层与提示生命周期完全解耦。定时器句柄带代际令牌，
   切换 / 打断 / `clear()` 时旧回调自动失效。

2. **叠加（队列）**：同一时刻只有一个提示槽；新的普通提示进入 FIFO 队列，当前提示
   到时（或 `dismiss()`）后晋升队首。相同文案（在屏或排队）去重，连点不刷屏。

3. **队列长度有界**：`maxQueue = floor(可接受最大等待 W_max / 单条展示时长 D)`。
   队尾最坏要等 `maxQueue × D`（当前 1 条 + 队前 Q-1 条）。本模块取
   `D = 3000ms`、`W_max = 9000ms` → **`maxQueue = 3`**（见 `queueCapacityFor`）。
   队列满默认 `overflow: 'reject'`（丢弃新提示，返回 `reason: 'queue_full'`，与既有自检契约一致）；
   可选 `overflow: 'replace-oldest'`（替换最旧排队项）。

4. **错误打断**：`kind` 为 `error` / `critical` 的提示**不排队**，立即打断当前提示上屏
   （`show(msg, 'error')` 或 `show(msg, { kind: 'error' })`）。否则用户连点五次出错要等
   五轮才看到最后一个错误。被打断的在屏提示已完成曝光、直接让出槽位且不回队；
   队列中等待的普通提示保留。同名错误在屏时去重且不重置时长；同名普通提示被同名错误
   按优先级升级打断。

## 三个结论（数值均在两成容差内，见 `bench/toast-results.json`）

| 结论 | 取值 | 依据 |
| --- | --- | --- |
| 展示时长 | **3000 ms**（容差带 2400–3600） | 行业常用 Toast 时长；存活时间恒等于配置值，显示即计时 |
| 队列长度 | **3 条**（不含在屏 1 条） | `floor(9000 / 3000) = 3`，队尾最坏等待 9s |
| 错误提示处理 | **打断当前提示、立即显示**（interrupt） | `shouldInterrupt('error'|'critical')`；错误绕过满队列 |

## 两种关闭实现的对照与选型

`bench/strategies.mjs` 用固定种子（20261203）的确定性故障注入各跑 12000 条生命周期：

| 方案 | 残留率（卡住不消失） | 实现复杂度分（越低越简单） | 排序 |
| --- | --- | --- | --- |
| **定时器管理（显示即启动，本模块采用）** | **0 / 12000 = 0** | 5（1 个触发原语、0 监听、2 清理点、0 兜底） | **1** |
| 动画结束事件管理（`animationend`） | 935 / 12000 ≈ **7.79%**（故障模型跳过率 8%） | 15（2 类事件监听、4 清理点、1 条必须的定时器兜底、6 个边界） | 2 |
| 旧实现：定时器挂在请求成功回调（回归对照） | 4151 / 12000 ≈ **34.59%**（弱网超时率 35%） | — | 故障复现 |

结论：按「残留率 → 实现复杂度」两项排序，**选定时器管理**。它时长可控、与渲染无关、
可注入时钟/调度器做确定性测试；动画结束事件与视觉同步但在动画被跳过
（`prefers-reduced-motion`、未挂载、取消、后台标签、`duration:0`）时不触发，
若要用必须再加定时器兜底——那本身就退化为定时器方案。

## 确定性重放

`bench/replay-scenario.mjs` 定义固定操作串 `weak-net-stacking-v1`（10 个操作：
弱网超时背景、连续入队、队列满、文案去重、两次错误打断），用 `createVirtualEnv`
虚拟时钟驱动真实的 `createToast`。同一串操作重放两次：

- 提示条数均为 **6**（3 次即时上屏 = 首条 + 2 次错误打断；3 次队列晋升）；
- 完整事件轨迹 `identicalTrace = true`；排水后残留 `stuck = 0`；
- 展示顺序：`资料已保存 → 网络超时，请重试 → 提交失败：字段为空 → 列表已刷新 → 草稿已同步 → 图片上传完成`。

## 用法

```js
import { createToast } from './toast/src/toast.mjs';

const toast = createToast();                 // 默认 duration=3000, maxQueue=3
toast.show('资料已保存');                     // { ok:true, shown:true }，此刻启动 3s 定时器
toast.show('列表已刷新');                     // { ok:true, shown:false, queued:1 }
toast.show('网络超时，请重试', 'error');      // 打断当前，立即显示
toast.tick();                                // 可选：注入时钟下手动驱动到期检查
toast.dismiss();                             // 手动关闭当前并切下一条
toast.clear();                               // 清空队列并关闭（登出/离页）
```

测试可注入确定性时钟与调度器：

```js
import { createToast, createVirtualEnv } from './toast/src/toast.mjs';
const env = createVirtualEnv();
const t = createToast({ now: env.now, scheduler: env.scheduler });
t.show('x'); env.tick(3000);                 // 定时器到期，自动关闭
```

## 自检与基准

```bash
node --test                                  # 全仓库自检（含 toast/test/toast.test.mjs、toast/test/replay.test.mjs）
node --test toast/test/toast.test.mjs toast/test/replay.test.mjs
node toast/bench/toast-bench.mjs             # 16 项检查 + 重放 + 策略对照，写 toast/bench/toast-results.json
```

文件：

- `src/toast.mjs` — 管理器、常量、`queueCapacityFor`、`shouldInterrupt`、`offsetFor`、`createVirtualEnv`
- `test/toast.test.mjs` — 既有契约测试 + 卡死/打断/队列公式/溢出/去重升级/配置校验
- `test/replay.test.mjs` — 同一操作串重放两次的条数与轨迹一致性
- `bench/replay-scenario.mjs` — 固定操作串与确定性重放
- `bench/strategies.mjs` — 残留率仿真与复杂度台账
- `bench/toast-bench.mjs` — 入口，产出 `bench/toast-results.json`
