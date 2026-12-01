
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createManagedBridge } from '../src/managed-bridge.mjs';

function makeBridge(overrides = {}) {
  let t = 0;
  const bridge = createManagedBridge({
    clock: () => t,
    defaultTimeoutMs: 100,
    timeouts: new Map([['fast', 50], ['slow', 300]]),
    concurrencyCap: 2,
    priorities: new Map([['fast', 3], ['slow', 1]]),
    agingMs: 40,
    cleanup: 'lazy',
    ...overrides,
  });
  return {
    bridge,
    setTime(v) { t = v; },
    get time() { return t; },
  };
}

test('正常调用：派发后回调成功，无残留', () => {
  const { bridge, setTime } = makeBridge();
  const sent = [];
  bridge.call(1, 'fast', {}, (m) => sent.push(m));
  assert.equal(sent.length, 1);
  setTime(10);
  const r = bridge.resolve(1, { v: 1 });
  assert.equal(r.ok, true);
  assert.equal(bridge.pendingCount?.() ?? bridge.snapshot().inflight, 0);
});

test('超时：越过 deadline 后 tick 判超时，lazy 进失效表', () => {
  const { bridge, setTime } = makeBridge({ cleanup: 'lazy' });
  bridge.call(1, 'fast', {}, () => {});
  setTime(50);
  bridge.tick();
  assert.equal(bridge.stats.timeouts, 1);
  assert.equal(bridge.snapshot().dead, 1);
  assert.deepEqual(bridge.snapshot().timedOutIds, [1]);
});

test('eager 策略：超时立即删，失效表恒为空', () => {
  const { bridge, setTime } = makeBridge({ cleanup: 'eager' });
  bridge.call(1, 'fast', {}, () => {});
  setTime(50);
  bridge.tick();
  assert.equal(bridge.snapshot().dead, 0);
  assert.equal(bridge.stats.swept, 1);
});

test('失效后晚到的回调被丢弃（lazy）', () => {
  const { bridge, setTime } = makeBridge({ cleanup: 'lazy' });
  bridge.call(1, 'fast', {}, () => {});
  setTime(50);
  bridge.tick();
  setTime(80);
  const r = bridge.resolve(1, { late: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'expired');
  assert.equal(bridge.stats.droppedLate, 1);
  assert.equal(bridge.stats.resolved, 0);
});

test('eager 下晚到回调走 unknown，同样被丢', () => {
  const { bridge, setTime } = makeBridge({ cleanup: 'eager' });
  bridge.call(1, 'fast', {}, () => {});
  setTime(50);
  bridge.tick();
  setTime(80);
  const r = bridge.resolve(1, {});
  assert.equal(r.reason, 'unknown');
  assert.equal(bridge.stats.unknownLate, 1);
});

test('并发上限：cap=2 时第三个调用排队，有完成后才放行', () => {
  const { bridge } = makeBridge({ concurrencyCap: 2 });
  const sent = [];
  const send = (m) => sent.push(m.id);
  bridge.call(1, 'fast', {}, send);
  bridge.call(2, 'fast', {}, send);
  bridge.call(3, 'fast', {}, send);
  assert.deepEqual(sent, [1, 2]);
  assert.equal(bridge.snapshot().queued, 1);
  bridge.resolve(1, {});
  assert.deepEqual(sent, [1, 2, 3]);
  assert.equal(bridge.snapshot().queued, 0);
});

test('队列内超时：没被派发的调用越过 deadline 也判超时', () => {
  const { bridge, setTime } = makeBridge({ concurrencyCap: 1 });
  const send = () => {};
  bridge.call(1, 'fast', {}, send);
  bridge.call(2, 'fast', {}, send); // 排队
  setTime(60); // 超过 fast 的 50ms 阈值
  bridge.tick();
  assert.ok(bridge.snapshot().timedOutIds.includes(2));
  assert.equal(bridge.stats.dispatched, 1); // 2 从未派发
});

test('优先级提权：等待够久的低优先级调用反超', () => {
  const { bridge, setTime } = makeBridge({
    concurrencyCap: 1,
    priorities: new Map([['hi', 3], ['lo', 1]]),
    agingMs: 40,
  });
  const sent = [];
  const send = (m) => sent.push(m.id);
  bridge.call(1, 'hi', {}, send); // 占住唯一名额
  bridge.call(2, 'lo', {}, send); // t=0 入队，优先级 1
  setTime(100); // lo 等待 100ms，提权 floor(100/40)=2 级 -> 有效优先级 3
  bridge.call(3, 'hi', {}, send); // 新来的 hi 有效优先级也是 3，但 id 更大
  bridge.resolve(1, {}); // 释放名额
  // lo(3,id=2) 与 hi(3,id=3) 同级，按 id 小者先出 -> lo 先放行
  assert.equal(sent[sent.length - 1], 2);
});

test('lazy 清理：下次调用顺带扫掉过 TTL 的失效记录', () => {
  const { bridge, setTime } = makeBridge({ cleanup: 'lazy', deadTtlFactor: 2 });
  bridge.call(1, 'fast', {}, () => {});
  setTime(50);
  bridge.tick(); // 超时入 dead，TTL = 50*(2-1)=50
  assert.equal(bridge.snapshot().dead, 1);
  setTime(120);
  bridge.call(2, 'fast', {}, () => {}); // 触发 sweep
  assert.equal(bridge.snapshot().dead, 0);
  assert.ok(bridge.stats.swept >= 1);
});

test('finish 区分真不回调与误判', () => {
  const { bridge, setTime } = makeBridge();
  bridge.call(1, 'fast', {}, () => {}); // 原生会返回
  bridge.call(2, 'fast', {}, () => {}); // 原生不回调
  setTime(50);
  bridge.tick();
  // 只有 id=1 真实完成
  bridge.finish(new Set([1]));
  assert.equal(bridge.stats.falseTimeouts, 1);
});

test('重放稳定性：同样的外部事件序列跑两次，快照一致', () => {
  function runOnce() {
    const env = makeBridge();
    const { bridge, setTime } = env;
    const events = [
      [0, 'call', 1, 'fast'], [5, 'call', 2, 'fast'], [20, 'done', 1],
      [60, 'tick'], [70, 'done', 2],
    ];
    for (const [at, kind, id, method] of events) {
      setTime(at);
      if (kind === 'call') bridge.call(id, method, {}, () => {});
      else if (kind === 'done') bridge.resolve(id, {});
      else bridge.tick();
    }
    bridge.finish(new Set([1]));
    return { stats: bridge.stats, snapshot: bridge.snapshot() };
  }
  assert.deepEqual(runOnce(), runOnce());
});

test('车道配额：满配额车道不堵死其他车道', () => {
  let t = 0;
  const bridge = createManagedBridge({
    clock: () => t,
    defaultTimeoutMs: 500,
    concurrencyCap: 4,
    laneOf: (m) => (m === 'long' ? 'long' : 'fast'),
    laneCaps: new Map([['long', 2], ['fast', 2]]),
  });
  const sent = [];
  const send = (m) => sent.push(`${m.id}:${m.method}`);
  bridge.call(1, 'long', {}, send);
  bridge.call(2, 'long', {}, send); // long 车道满
  bridge.call(3, 'fast', {}, send); // fast 仍应放行
  bridge.call(4, 'fast', {}, send);
  assert.deepEqual(sent, ['1:long', '2:long', '3:fast', '4:fast']);
  bridge.call(5, 'long', {}, send); // long 满，排队
  assert.equal(bridge.snapshot().queued, 1);
});

test('缺省超时：未配置方法用 defaultTimeoutMs', () => {
  const { bridge, setTime } = makeBridge({ timeouts: new Map() });
  bridge.call(1, 'unknown', {}, () => {});
  setTime(99);
  bridge.tick();
  assert.equal(bridge.stats.timeouts, 0);
  setTime(100);
  bridge.tick();
  assert.equal(bridge.stats.timeouts, 1);
});
