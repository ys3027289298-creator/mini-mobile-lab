# network

弱网：离线队列（有效期、依赖重放）+ 网络状态判定（迟滞阈值）。

`node --test` 跑自检。

## 有效期

每个请求按业务类别带一个上限，不统一给一个数：

| 类别 | 上限 | 为什么是这个值 |
| --- | --- | --- |
| `inventory.query` | 30s | 库存秒级变化，更久重放读到的是过时数据 |
| `catalog.query` | 10min | 商品列表可接受 10min 陈旧 |
| `profile.query` | 24h | 个人资料一天内基本不变 |
| `order.create` | 2min | 再晚重放已经是另一笔生意，会重复下单 |
| `order.pay` | 1min | 支付窗口比下单更短 |
| `order.cancel` | 10min | 撤单可容忍更久 |
| `share.post` | 0 | 不可撤销副作用，不入队 |

规则：`effective = min(类别上限, 请求自报 ttlMs)`，调用方只能收紧不能延长；未知类别默认 0（拒绝重放）。有效期在入队时冻结成 `expiresAt`，重放前和每次发送前都会剔除过期项。

代价取舍（离线时长按 30s~2h 对数均匀采样，5 万次）：TTL 小于等于业务窗口时不会错误重放，但窗口越短，用户白等的比例越高；TTL 超过窗口后，错误重放率随 TTL 上升（库存 30s 窗口下，TTL 拉到 10min 时约 54% 的重放会拿到过时读数）。所以 TTL 取窗口本身，而不是更短或更长。

## 判定阈值

状态机：连续失败 N 次判离线，连续成功 M 次判恢复。

- 判离线窗口 `W = N × probeMs`：真实断网短于 W 视为抖动，不切换。
- 恢复窗口 `R = M × probeMs`：真实恢复短于 R 时不切回在线。

默认 `N=3, M=2, probeMs=3s`，即 W=9s、R=6s。这个组合的理由：

- W 略低于常见单次探测超时(约 10s)，真断网在一个探测周期内就能判离线；
- W/R 高于电梯、地库常见的 1~5s 抖动，这类抖动不会来回切换；
- 实测：同一段抖动序列（60s 内 12 次短失败 + 300s 真断网），`N=1,M=1` 切换 10 次，`N=3,M=2` 切换 2 次；`N=5,M=3` 也是 2 次，但平均判离线延迟从 7.4s 拉长到 13.4s。所以 N 再大只增加延迟，不减少切换。

切换次数与真实断网时长的关系：断网 < W 不切换；断网 >= W 且恢复 >= R 时每周期切换 2 次；恢复 < R 时只在第一次切换。`estimateSwitches({ burstMs, goodMs, ... })` 把周期折算成 probe 序列后直接跑 `predictSwitches`，与 `simulateNetState` 逐 probe 模拟逐项相等（0 误差，不是近似）。同一抖动序列跑两次结果逐字段相同：状态机无随机、不读时钟，输入序列相同即结果相同。

## 依赖表达

请求可以用 `key` 和 `dependsOn` 声明依赖：

```js
q.push({ kind: 'order.create', key: 'create-1', ... });
q.push({ kind: 'order.pay', key: 'pay-1', dependsOn: 'create-1', ... });
```

- 支持后向依赖（前提先入队）和前向依赖（前提后入队，`allowForwardDeps` 默认开）；
- 重放时只有 `dependsOn` 全部满足的请求才能发，依赖方不会越过前提；
- 前提过期或失败时，依赖方一并剔除（`blocked` 计数），不会带着空前提重放；
- 依赖也占内存：每条请求记住它依赖谁，每条边一个 id（或前向 key），`maxDeps` 默认 16 防止单条请求挂太多边。`stats()` 给出 `dependencyEdges` 和估算字节数；重放后边会被清掉，内存随重放回落。

## API

```js
import { createOfflineQueue, createNetState, createTtlPolicy } from './network.mjs';

const q = createOfflineQueue({ ttlPolicy: createTtlPolicy() });
q.push({ kind: 'inventory.query', key: 'inv', url: '/api/inventory' });
q.setOnline(false);
// ...
q.setOnline(true);
const r = await q.flush(async (req) => fetch(req.url));
// r = { sent, left, expired, blocked, failed, stalled }

const net = createNetState({ failThreshold: 3, okThreshold: 2, probeMs: 3000 });
net.report(true); // 'online' | 'offline'
net.transitions; // 状态切换次数
```

队列 `flush` 返回值在离线时保持旧形状 `{ sent, left }`，在线时额外带 `expired/blocked/failed/stalled`。
