# permission

`node --test` 跑自检。

## 要解决的问题

权限弹窗过频、一个功能问三次。根因：每次调用各自检查、没权限就各自申请；
并发调用同时发现没权限就同时发起申请，于是同一权限弹多次窗。

## 三个关键参数

1. **串行化方式**：`ensure(p, ask)` 按权限 key 维护 in-flight Promise。
   同一权限的并发调用只有第一个真正调用 `ask` 弹窗，其余 await 同一个
   Promise 并拿到 `shared: true, prompts: 0`。不同权限互不阻塞。
   事件循环单线程下先写 Map 再 await，无竞态；同一串并发调用重放，
   弹窗次数确定一致。
2. **冷却期 `COOLDOWN_MS = 7 天`**：由「用户重新考虑的概率随时间的变化」
   定出的经验拐点——短于七天再问会惹恼用户，长于七天用户想用时找不到入口。
   容差 ±20%（5.6～8.4 天）。临时拒绝（denied）在冷却期内再调用不弹窗，
   返回 `{ cooldown: true, retryAfter }`；到期后才允许再问一次并刷新时间戳。
3. **核心功能判定**：由「该权限缺失时功能可用性」定出，`describe(p, { availability })`
   中 `availability === 0` 即核心。核心功能不授权就用不了，冷却期不适用，
   被拒后返回 `mustSettings: true` 直接引导去设置页，省掉中间等待。

## 三种申请结果，分别处理

- `granted` 已授权：再调用直接跳过，不弹窗。
- `denied` 临时拒绝：进入冷却期（核心功能除外），到期可再问。
- `blocked` 永久拒绝（勾选不再询问 / `answer === 'never'`）：只有设置页一条路，
  绝不当临时拒绝重试，避免反复弹窗。

## 例外：系统一次性权限

`describe(p, { kind: 'oneshot' })` 标记「仅本次允许」类权限。系统层面本就
一次性，下次调用需重新申请，因此豁免冷却，拒绝后可立即再问；授权经
`consume(p)` 消费后回到 `unknown`。永久拒绝仍走设置页，不豁免。

## 接口

- `createPermission({ now, cooldownMs })`：`now` 可注入假时钟，测试不用真等七天。
- `describe(p, { availability, kind })` / `status(p)` / `request(p, answer)` /
  `denyTwice(p)` / `consume(p)` / `cooldownLeft(p)` / `reset(p)` / `snapshot()`
- `ensure(p, ask)`：统一异步入口，串行化、冷却、核心/一次性分流都在这里。
- `requestAll(perm, list, ask)`：批量，串行复用 `ensure`，返回 `prompts` 弹窗总数。
