# timer

倒计时模块：纯函数核心、按实例存状态、活跃度回收、服务端对账、操作重放。

`node --test` 跑全部自检（仓库根 `npm test` 会跑所有模块）。
`node timer/bench/compare-state.mjs` 把「模块级全局状态」和「按实例存」两种做法
在同一组工作量上各算一次，结果写到 `timer/bench/comparison-results.json`。

## 两个零时长探针

零时长在真实使用里不会出现，但它是暴露共享状态最省事的探针：

- `duration: 0` 立即完成：`remaining === 0 && done === true`；
- `duration: 0` 且 `paused: true`：保持暂停，`remaining === 0 && done === false`
  （与纯函数 `tick(0, 0, { paused: true })` 的语义一致）。

这两个用例单独跑都过；旧实现把 `remaining` / `paused` 挂在模块级变量上，
同一进程一起跑时，先跑的实例留下的暂停标记和剩余值被后跑的读到——
第二个计时器会覆盖第一个的剩余时间，界面上两个数字一起跳。

## 状态怎么存

- 每个计时器是一个 `Timer` 实例（`createTimer(options)` 或 `new Timer(options)`），
  状态是实例自己的普通对象，不存在模块级的计时器状态槽
  （模块级只有 id 序号这类无状态分配器）。
- 多实例用 `createTimerRegistry(options)`：内部 `Map<id, Timer>`，
  **键是创建时分配的标识**（`options.id` 可指定，否则自动生成 `timer-...`）。
- **回收时机在销毁回调里**：`timer.destroy()` 会触发注册时传入的 `onDestroy`，
  注册表据此 `Map.delete(id)`；`registry.destroy(id)` / `dispose()` 走同一条路。

```js
const r = createTimerRegistry({ now: () => Date.now(), interval: 1000 });
const a = r.create({ id: 'a', duration: 60_000 });
const b = r.create({ id: 'b', duration: 120_000 });
r.tickAll(Date.now());      // 宿主按跳动间隔调用；模块不自己起 interval
r.destroy('a');             // 销毁回调删键
```

剩余时间始终是 `remaining = max(0, duration - elapsed)`，每个实例各算各的。

## 活跃度回收

只靠显式销毁会漏（卡片关闭没走回调、跑完的实例跳动停了但键还在），
注册表会一直涨、开十个计时器就开始卡。回收按活跃度判：

- 每个 `tick(at)` 刷新 `lastTickAt`（最近一次跳动的时间戳）；
- 阈值由跳动间隔定出：`staleThreshold(interval) = interval * 20`
  （常量 `STALE_TICK_MULTIPLIER = 20`，默认间隔 `DEFAULT_TICK_INTERVAL_MS = 1000`
  ⇒ 默认阈值 20000ms）；
- `registry.sweep(now)`（别名 `reapStale` / `cleanupStale`）清掉
  `now - lastTickAt > interval * 20` 的条目（严格超过阈值；被清实例走 `destroy()`）。

正常跳动的实例年龄始终在一个间隔量级，不会被误清；被遗弃的条目最多
20 个跳动周期后回收。

## 服务端对账（应用从后台恢复）

服务端存的是**开始时刻**，客户端的 `remaining` 只作展示。应用从后台恢复时
按服务端开始时刻重算，本地累计/挂起造成的偏差一次抹掉：

```js
// 单个实例
timer.reconcile(serverStartedAt, now); // remaining = max(0, duration - (now - serverStartedAt))

// 注册表批量：快照支持对象 { id: startedAt }、Map 或 (id) => ts
r.resumeFromBackground(now, { a: -56_000 });
r.onResume(({ at, snapshots }) => { /* 刷新界面 */ });

// 挂到平台的恢复事件（浏览器 visibilitychange=visible 或原生 resume 总线）
bindAppResume(r, { target: eventBus, event: 'resume', getServerSnapshot: fetchServerStarts, now: () => Date.now() });
```

## 重放确定性

`replayTimerOperations(ops)` 把 `create / start / tick / pause / resume /
reconcile / destroy / sweep` 事件流折叠到纯状态机 `reduceTimerEvent` 上，
每个事件带显式时间戳。同一串操作重放两次，`remainingTrace` 逐点相同
（`sameReplayTrace`）。后台缺口后若不做 reconcile，本地剩余会停在旧值；
对账生效时两次重放都得到服务端权威值——重放不一致就说明对账没接上。

## 两种做法各算一次

`STATE_STRATEGIES` 给了「模块级全局状态」与「按实例存」的指标对照：
单实例假设下全局做法成立（`pickStateStrategy(1) === 'global'`），
并发两个及以上就必须按实例存（`pickStateStrategy(10) === 'perInstance'`）。
bench 用固定工作量实测：双计时器共用全局槽时第二次 tick 后槽内剩余是
1800 而 A 的正确值是 800（串状态）；按实例存的 10 个计时器数值全部独立准确，
闲置 8 个在 `20×interval` 阈值处被 sweep 回收，2000 个建键一次清扫归零；
两次重放轨迹一致、对账把后台偏差抹掉。
