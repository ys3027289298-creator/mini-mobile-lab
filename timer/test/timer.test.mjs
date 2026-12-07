
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tick,
  compensate,
  createRegistry,
  display,
  createTimer,
  Timer,
  createTimerRegistry,
  TimerRegistry,
  createTimerStore,
  staleThreshold,
  isStaleEntry,
  remainingFromTotal,
  STALE_TICK_MULTIPLIER,
  initialTimerState,
  reduceTimerEvent,
  replayTimerOperations,
  sameReplayTrace,
  STATE_STRATEGIES,
  pickStateStrategy,
  bindAppResume,
} from '../src/timer.mjs';

// ---------- 原有纯函数自检（保持不变） ----------

test('正常倒计时', () => {
  assert.equal(tick(1000, 200).remaining, 800);
});
test('归零标记完成', () => {
  assert.equal(tick(1000, 2000).done, true);
});
test('暂停不减少', () => {
  assert.equal(tick(1000, 500, { paused: true }).remaining, 1000);
});
test('不会出现负数', () => {
  assert.equal(tick(100, 999).remaining, 0);
});
test('后台补偿按真实时间', () => {
  assert.equal(compensate(0, 3000, 5000).remaining, 2000);
});
test('后台已超时直接完成', () => {
  assert.equal(compensate(0, 9000, 5000).done, true);
});
test('多实例互不干扰', () => {
  const r = createRegistry();
  r.start('a', 1000, 0);
  r.start('b', 2000, 0);
  assert.equal(r.size, 2);
});
test('同 id 不能重复启动', () => {
  const r = createRegistry();
  r.start('a', 1000, 0);
  assert.equal(r.start('a', 1000, 0).reason, 'exists');
});
test('停止后移除', () => {
  const r = createRegistry();
  r.start('a', 1000, 0);
  assert.equal(r.stop('a').ok, true);
});
test('显示向上取整秒', () => {
  assert.equal(display(1500).seconds, 2);
});
test('显示分钟与秒', () => {
  assert.equal(display(65000).minutes, 1);
});

// ---------- 两个零时长探针：共享状态的最省事暴露 ----------
//
// 旧实现把 remaining/paused 挂在模块级变量上：
//   用例 A「时长零立即完成」与用例 B「时长零且已暂停」单独跑都过，
//   同一进程一起跑时，先跑的那个留下的暂停/剩余标记被后跑的读到，第二个挂。
// 按实例存之后，每个 Timer 一份状态，下面这些顺序组合都必须过。

test('探针 A：时长零立即完成', () => {
  const t = createTimer({ id: 'zero', duration: 0, at: 0 });
  assert.equal(t.remaining, 0);
  assert.equal(t.done, true);
  assert.equal(t.paused, false);
});

test('探针 B：时长零且已暂停（暂停语义与 tick 一致：不结算完成）', () => {
  const t = createTimer({ id: 'zero-paused', duration: 0, paused: true, at: 0 });
  assert.equal(t.remaining, 0);
  assert.equal(t.done, false);
  assert.equal(t.paused, true);
  // 再来一跳也保持暂停
  const snap = t.tick(1000);
  assert.equal(snap.remaining, 0);
  assert.equal(snap.done, false);
  assert.equal(snap.paused, true);
});

test('两个零时长用例在同一进程顺序跑，状态互不污染', () => {
  const a = createTimer({ id: 'case-immediate', duration: 0, at: 0 });
  const b = createTimer({ id: 'case-paused', duration: 0, paused: true, at: 0 });
  assert.equal(a.done, true);
  assert.equal(a.paused, false);
  assert.equal(b.done, false);
  assert.equal(b.paused, true);
  // 交叉跳动：A 已完成不受影响，B 仍暂停
  a.tick(50);
  b.tick(50);
  assert.equal(a.done, true);
  assert.equal(b.paused, true);
  assert.equal(b.remaining, 0);
});

test('两个探针用注册表 id 键控，两种创建顺序结果一致', () => {
  for (const order of [['immediate', 'paused'], ['paused', 'immediate']]) {
    const r = createTimerRegistry({ now: () => 0 });
    if (order[0] === 'immediate') {
      r.create({ id: 'z', duration: 0, at: 0 });
      r.create({ id: 'p', duration: 0, paused: true, at: 0 });
    } else {
      r.create({ id: 'p', duration: 0, paused: true, at: 0 });
      r.create({ id: 'z', duration: 0, at: 0 });
    }
    r.tickAll(1);
    const z = r.get('z').snapshot();
    const p = r.get('p').snapshot();
    assert.equal(z.remaining, 0);
    assert.equal(z.done, true);
    assert.equal(z.paused, false);
    assert.equal(p.remaining, 0);
    assert.equal(p.done, false);
    assert.equal(p.paused, true);
  }
});

// ---------- 按实例存：id 键控、互不覆盖 ----------

test('剩余时间 = 总时长 - 已过时间，后创建的计时器不覆盖先创建的', () => {
  const r = createTimerRegistry({ now: () => 0 });
  const a = r.create({ id: 'a', duration: 1000, at: 0 });
  const b = r.create({ id: 'b', duration: 2000, at: 0 });
  assert.equal(a.remaining, 1000);
  assert.equal(b.remaining, 2000);
  r.tick('a', 200); // A 过了 200
  r.tick('b', 200); // B 也过了 200
  assert.equal(a.remaining, 800); // 1000 - 200
  assert.equal(b.remaining, 1800); // 2000 - 200，没有被 A 的差值改写
  assert.equal(r.size(), 2);
});

test('创建时分配标识；可显式指定 id；默认 id 唯一', () => {
  const t1 = createTimer({ duration: 100 });
  const t2 = createTimer({ duration: 100 });
  assert.notEqual(t1.id, t2.id);
  assert.match(t1.id, /^timer-/);
  const r = createTimerRegistry();
  const t = r.create({ id: 'card-42', duration: 1000 });
  assert.equal(t.id, 'card-42');
  assert.equal(r.get('card-42')?.id, 'card-42');
});

test('重复 id 默认报错；onDuplicate=return 返回已有实例', () => {
  const r = createTimerRegistry({ now: () => 0 });
  r.create({ id: 'a', duration: 1000, at: 0 });
  assert.throws(() => r.create({ id: 'a', duration: 2000, at: 0 }), /already exists/);
  const existing = r.create({ id: 'a', duration: 2000, at: 0, onDuplicate: 'return' });
  assert.equal(existing.duration, 1000); // 没有被新参数改写
  assert.equal(r.size(), 1);
});

test('new Timer 与 createTimer 工厂等价', () => {
  const t = new Timer({ id: 'cls', duration: 5000, at: 0 });
  assert.ok(t instanceof Timer);
  assert.equal(t.remaining, 5000);
  t.tick(1000);
  assert.equal(t.remaining, 4000);
  assert.equal(typeof createTimer({ duration: 1 }).tick, 'function');
});

// ---------- 销毁回调：回收时机 ----------

test('timer.destroy 的销毁回调把注册表的键删掉', () => {
  const r = createTimerRegistry({ now: () => 0 });
  const t = r.create({ id: 'a', duration: 1000, at: 0 });
  assert.equal(r.size(), 1);
  const snap = t.destroy();
  assert.equal(snap.destroyed, true);
  assert.equal(r.size(), 0);
  assert.equal(r.has('a'), false);
  // 重复销毁幂等，不抛
  assert.equal(t.destroy().destroyed, true);
});

test('registry.destroy 走实例销毁回调；不存在的 id 返回 not_found', () => {
  const r = createTimerRegistry({ now: () => 0 });
  r.create({ id: 'a', duration: 1000, at: 0 });
  assert.deepEqual(r.destroy('a'), { ok: true, id: 'a' });
  assert.equal(r.size(), 0);
  assert.deepEqual(r.destroy('a'), { ok: false, reason: 'not_found' });
});

test('dispose 回收全部实例', () => {
  const r = createTimerRegistry();
  r.create({ id: 'a', duration: 1 });
  r.create({ id: 'b', duration: 2 });
  r.create({ id: 'c', duration: 3 });
  const res = r.dispose();
  assert.equal(res.ok, true);
  assert.equal(r.size(), 0);
  assert.deepEqual(r.ids(), []);
});

test('销毁后的实例方法返回快照而不是抛错', () => {
  const t = createTimer({ duration: 1000, at: 0 });
  t.destroy();
  assert.doesNotThrow(() => {
    t.tick(100);
    t.pause(100);
    t.resume(200);
    t.reconcile(0, 300);
  });
  assert.equal(t.remaining, 1000);
});

test('onDone 回调在归零那一刻触发一次', () => {
  const events = [];
  const t = createTimer({ duration: 300, at: 0 });
  t.onDone((snap) => events.push(snap.remaining));
  t.tick(100); // 绝对时间戳：已过 100
  t.tick(200); // 已过 200
  assert.equal(events.length, 0);
  t.tick(300); // 已过 300 => 归零
  assert.equal(events.length, 1);
  assert.equal(events[0], 0);
  t.tick(400); // 已完成不再重复触发
  assert.equal(events.length, 1);
});

// ---------- 活跃度回收：阈值 = 跳动间隔 × 20 ----------

test('回收阈值由跳动间隔定出，倍数是 20', () => {
  assert.equal(STALE_TICK_MULTIPLIER, 20);
  assert.equal(staleThreshold(1000), 20000);
  assert.equal(staleThreshold(500), 10000);
  assert.equal(staleThreshold(1000, 3), 3000);
});

test('isStaleEntry 按 lastTickAt 与阈值严格判定', () => {
  const entry = { interval: 1000, lastTickAt: 0 };
  assert.equal(isStaleEntry(entry, 20000), false); // 恰好阈值：未超过
  assert.equal(isStaleEntry(entry, 20001), true);  // 超过
  assert.equal(isStaleEntry({ interval: 1000, startedAt: 0 }, 20001), true); // 无 lastTick 用 startedAt
  assert.equal(isStaleEntry(null, 1000), false);
});

test('sweep 清掉长期不跳动的条目，保留刚跳过的', () => {
  const r = createTimerRegistry({ now: () => 0, interval: 1000 });
  const live = r.create({ id: 'live', duration: 999999, at: 0 });
  r.create({ id: 'dead', duration: 999999, at: 0 });
  r.tick('live', 1000); // live 持续有跳动
  const at = 20001;     // dead 的 lastTickAt=0，年龄 20001 > 20000
  const res = r.sweep(at);
  assert.deepEqual(res.removed, ['dead']);
  assert.equal(res.removedCount, 1);
  assert.equal(r.size(), 1);
  assert.equal(r.has('live'), true);
  assert.equal(live.lastTickAt, 1000);
});

test('边界：恰好 20 个间隔不清，多 1ms 才清', () => {
  const r = createTimerRegistry({ now: () => 0, interval: 1000 });
  r.create({ id: 'b', duration: 999999, at: 0 });
  assert.equal(r.sweep(20000).removedCount, 0);
  assert.equal(r.size(), 1);
  assert.equal(r.sweep(20001).removedCount, 1);
  assert.equal(r.size(), 0);
});

test('十个计时器并存：数值各自准确，清扫按活跃度回收 8 留 2，销毁再删 1', () => {
  const r = createTimerRegistry({ now: () => 0, interval: 1000 });
  const timers = [];
  for (let i = 0; i < 10; i += 1) {
    timers.push(r.create({ id: `t${i}`, duration: 60000 + i * 1000, at: 0 }));
  }
  for (let round = 1; round <= 5; round += 1) r.tickAll(round * 1000);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(r.get(`t${i}`).remaining, 60000 + i * 1000 - 5000);
  }
  // t0/t1 继续跳；t2..t9 被遗弃（没销毁、也没再跳）
  r.tick('t0', 26000);
  r.tick('t1', 26000);
  const sw = r.sweep(26001);
  assert.equal(sw.removedCount, 8);
  assert.deepEqual(r.ids().sort(), ['t0', 't1']);
  // 显式销毁回调再回收一个
  assert.deepEqual(r.destroy('t0'), { ok: true, id: 't0' });
  assert.deepEqual(r.ids(), ['t1']);
  assert.equal(timers[9].destroyed, true); // 被 sweep 清掉的实例确实走了 destroy
});

test('规模：建 2000 个键不销毁会涨；一次 sweep 按阈值全部回收', () => {
  const r = createTimerRegistry({ now: () => 0 });
  for (let i = 0; i < 2000; i += 1) r.create({ id: `scale-${i}`, duration: 100000, at: 0 });
  assert.equal(r.size(), 2000); // 按实例存要维护一堆键
  const res = r.sweep(staleThreshold(1000) + 1);
  assert.equal(res.removedCount, 2000);
  assert.equal(r.size(), 0);
});

test('别名 createTimerStore / reapStale / cleanupStale 可用', () => {
  const r = createTimerStore({ now: () => 0 });
  r.create({ id: 'a', duration: 10, at: 0 });
  assert.equal(typeof r.reapStale, 'function');
  assert.equal(typeof r.cleanupStale, 'function');
  assert.equal(r.reapStale(100000).removedCount, 1);
});

test('TimerRegistry 可 new；register/clear/getTimer 与实例别名可用', () => {
  const r = new TimerRegistry({ now: () => 0 });
  assert.equal(typeof r.create, 'function');
  const t = r.register({ id: 'a', duration: 1000, at: 0 });
  assert.equal(r.getTimer('a'), t);
  assert.equal(t.getRemaining(), 1000);
  assert.equal(t.getState().id, 'a');
  t.tick(300);
  assert.equal(t.getRemaining(), 700);
  assert.equal(typeof t.dispose, 'function');
  t.dispose();
  assert.equal(r.size(), 0);
  r.register({ id: 'b', duration: 1, at: 0 });
  r.clear();
  assert.equal(r.size(), 0);
});

test('reconcileAll 只对账不发恢复通知；resumeFromBackground 会通知', () => {
  const r = createTimerRegistry({ now: () => 0 });
  r.create({ id: 'a', duration: 10000, at: 0 });
  let calls = 0;
  r.onResume(() => { calls += 1; });
  const snap = r.reconcileAll(0, { a: -5000 });
  assert.equal(snap.a.remaining, 5000);
  assert.equal(calls, 0);
  r.resumeFromBackground(0, { a: -5000 });
  assert.equal(calls, 1);
});

// ---------- 客户端与服务端对账：恢复时按服务端开始时刻重算 ----------

test('reconcile 用服务端开始时刻重算，本地累计偏差被抹掉', () => {
  const t = createTimer({ id: 's', duration: 10000, at: 0 });
  t.tick(100); // 本地走了 100ms，显示 9900（可能还有调度漂移）
  assert.equal(t.remaining, 9900);
  // 服务端存的开始时刻是 -4000（同一时间域），当前 0 => 权威已过 4000
  const snap = t.reconcile(-4000, 0);
  assert.equal(snap.remaining, 6000); // 10000 - 4000
  assert.equal(t.remaining, 6000);
  assert.equal(t.serverStartedAt, -4000);
  // 对账后再跳 500ms，在新基准上继续
  t.tick(500);
  assert.equal(t.remaining, 5500);
});

test('服务端显示已超时：对账直接 done', () => {
  const t = createTimer({ duration: 5000, at: 0 });
  const snap = t.reconcile(-9000, 0); // 已过 9000 > 5000
  assert.equal(snap.remaining, 0);
  assert.equal(snap.done, true);
});

test('registry.resumeFromBackground 支持对象 / Map / 函数三种服务端快照', () => {
  const r1 = createTimerRegistry({ now: () => 0 });
  r1.create({ id: 'a', duration: 10000, at: 0 });
  const out1 = r1.resumeFromBackground(0, { a: -5000 });
  assert.equal(out1.a.remaining, 5000);

  const r2 = createTimerRegistry({ now: () => 0 });
  r2.create({ id: 'a', duration: 10000, at: 0 });
  const out2 = r2.resumeFromBackground(0, new Map([['a', -7000]]));
  assert.equal(out2.a.remaining, 3000);

  const r3 = createTimerRegistry({ now: () => 0 });
  r3.create({ id: 'a', duration: 10000, at: 0 });
  const out3 = r3.resumeFromBackground(0, (id) => (id === 'a' ? -2000 : null));
  assert.equal(out3.a.remaining, 8000);
});

test('resumeFromBackground 触发 onResume 订阅', () => {
  const r = createTimerRegistry({ now: () => 0 });
  r.create({ id: 'a', duration: 10000, at: 0 });
  const calls = [];
  const off = r.onResume((payload) => calls.push(payload.at));
  r.resumeFromBackground(1234, { a: 0 });
  assert.deepEqual(calls, [1234]);
  off();
  r.resumeFromBackground(1235, { a: 0 });
  assert.deepEqual(calls, [1234]); // 退订后不再收到
});

test('bindAppResume 挂到 resume 事件即对账；visibilitychange 只在 visible 对账', () => {
  const makeBus = (visibilityState) => ({
    visibilityState,
    handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
    removeEventListener(type) { delete this.handlers[type]; },
    emit(type) { this.handlers[type]?.({}); },
  });

  const bus = makeBus('visible');
  const r = createTimerRegistry({ now: () => 1000 });
  r.create({ id: 'a', duration: 10000, at: 0 });
  let resumes = 0;
  r.onResume(() => { resumes += 1; });
  const unbind = bindAppResume(r, {
    target: bus,
    event: 'visibilitychange',
    getServerSnapshot: () => ({ a: -9000 }),
    now: () => 1000,
  });
  bus.visibilityState = 'hidden';
  bus.emit('visibilitychange'); // 后台那次变化不对账
  assert.equal(resumes, 0);
  assert.equal(r.get('a').remaining, 10000);
  bus.visibilityState = 'visible';
  bus.emit('visibilitychange'); // 恢复到前台 => 按服务端开始时刻重算
  assert.equal(resumes, 1);
  assert.equal(r.get('a').remaining, 0); // 1000 - (-9000) = 10000 已超时
  assert.equal(r.get('a').done, true);
  unbind();
  bus.emit('visibilitychange');
  assert.equal(resumes, 1);
});

test('bindAppResume 对普通 resume 事件总线直接生效，无 target 时安全返回', () => {
  const bus = { handlers: {}, addEventListener(t, fn) { this.handlers[t] = fn; }, removeEventListener(t) { delete this.handlers[t]; } };
  const r = createTimerRegistry({ now: () => 0 });
  r.create({ id: 'a', duration: 10000, at: 0 });
  bindAppResume(r, { target: bus, event: 'resume', getServerSnapshot: { a: -5000 }, now: () => 0 });
  bus.handlers.resume?.();
  assert.equal(r.get('a').remaining, 5000);
  assert.equal(typeof bindAppResume(r, null), 'function');
});

// ---------- 重放确定性：同一串操作两次，剩余时间轨迹相同 ----------

const replayOps = [
  { op: 'create', id: 'a', duration: 10000, at: 0 },
  { op: 'tick', id: 'a', at: 1000 },
  { op: 'pause', id: 'a', at: 2000 },
  { op: 'resume', id: 'a', at: 5000 },
  { op: 'tick', id: 'a', at: 6000 },
  { op: 'reconcile', id: 'a', serverStartedAt: -4000, at: 7000 },
];

test('同一串操作重放两次，剩余时间轨迹逐点相同', () => {
  const r1 = replayTimerOperations(replayOps);
  const r2 = replayTimerOperations(replayOps);
  assert.equal(sameReplayTrace(r1, r2), true);
  assert.deepEqual(r1.remainingTrace.map((s) => s.remaining), [10000, 9000, 9000, 9000, 8000, 0]);
  assert.deepEqual(JSON.stringify(r1.remainingTrace), JSON.stringify(r2.remainingTrace));
});

test('重放中暂停的墙钟时间不计入已过', () => {
  const rp = replayTimerOperations([
    { op: 'create', id: 'p', duration: 10000, at: 0 },
    { op: 'pause', id: 'p', at: 1000 },
    { op: 'resume', id: 'p', at: 9000 }, // 暂停了 8s
    { op: 'tick', id: 'p', at: 10000 },  // 恢复后只过 1s
  ]);
  const last = rp.remainingTrace.at(-1);
  assert.equal(last.remaining, 9000); // 10000 - 1000（创建后无 tick，暂停前也没跳）- 1000
});

test('重放 sweep 操作与注册表同判据', () => {
  const rp = replayTimerOperations([
    { op: 'create', id: 'x', duration: 1000, at: 0 },
    { op: 'sweep', at: 20001 },
  ]);
  assert.deepEqual(rp.sweeps[0].removed, ['x']);
  assert.equal(rp.finalStates.length, 0);
});

test('Timer 实例方法与纯状态转移 reduceTimerEvent 结果一致', () => {
  const t = createTimer({ id: 'p', duration: 5000, at: 0 });
  t.tick(1000);
  t.pause(2000);
  t.resume(4000);
  t.tick(5000);

  let s = initialTimerState({ id: 'p', duration: 5000 });
  s = reduceTimerEvent(s, { type: 'start', at: 0 });
  s = reduceTimerEvent(s, { type: 'tick', at: 1000 });
  s = reduceTimerEvent(s, { type: 'pause', at: 2000 });
  s = reduceTimerEvent(s, { type: 'resume', at: 4000 });
  s = reduceTimerEvent(s, { type: 'tick', at: 5000 });
  assert.equal(t.remaining, s.remaining);
  assert.equal(t.remaining, 3000);
});

test('remainingFromTotal 公式与夹零', () => {
  assert.equal(remainingFromTotal(1000, 200), 800);
  assert.equal(remainingFromTotal(100, 999), 0);
});

// ---------- 两种做法对照与选型 ----------

test('全局/按实例两种策略都给出指标，多实例必须选按实例', () => {
  assert.ok(STATE_STRATEGIES.global.accuracy < STATE_STRATEGIES.perInstance.accuracy);
  assert.equal(STATE_STRATEGIES.global.isolation, 0);
  assert.equal(STATE_STRATEGIES.perInstance.isolation, 1);
  assert.equal(pickStateStrategy(0), 'global');
  assert.equal(pickStateStrategy(1), 'global'); // 单实例假设下全局成立
  assert.equal(pickStateStrategy(2), 'perInstance');
  assert.equal(pickStateStrategy(10), 'perInstance');
});
