
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createToast,
  shouldInterrupt,
  offsetFor,
  createVirtualEnv,
  queueCapacityFor,
  TOAST_DURATION_MS,
  TOAST_MAX_QUEUE,
  MAX_ACCEPTABLE_WAIT_MS,
} from '../src/toast.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('空时直接显示', () => {
  const t = createToast();
  assert.equal(t.show('a').shown, true);
});
test('相同文案去重', () => {
  const t = createToast();
  t.show('a');
  assert.equal(t.show('a').reason, 'duplicate');
});
test('不同文案排队', () => {
  const t = createToast();
  t.show('a');
  assert.equal(t.show('b').queued, 1);
});
test('队列满拒绝', () => {
  const t = createToast({ maxQueue: 1 });
  t.show('a'); t.show('b');
  assert.equal(t.show('c').reason, 'queue_full');
});
test('到时切换到下一个', () => {
  const c = clock();
  const t = createToast({ duration: 100, now: c.now });
  t.show('a'); t.show('b');
  c.tick(200);
  assert.equal(t.tick().current.msg, 'b');
});
test('未到时不变', () => {
  const c = clock();
  const t = createToast({ duration: 100, now: c.now });
  t.show('a');
  assert.equal(t.tick().advanced, false);
});

test('错误提示打断', () => {
  assert.equal(shouldInterrupt('error'), true);
});
test('普通提示不打断', () => {
  assert.equal(shouldInterrupt('info'), false);
});
test('顶部偏移', () => {
  assert.equal(offsetFor({ top: 44 }).y, 44);
});
test('底部偏移为负', () => {
  assert.equal(offsetFor({ bottom: 34, place: 'bottom' }).y, -34);
});

// —— 反馈修复：定时器在显示那一刻启动，与请求回调无关 ——

test('展示即起定时器：到达展示时长自动关闭', () => {
  const env = createVirtualEnv(0);
  const t = createToast({ duration: 1000, now: env.now, scheduler: env.scheduler });
  t.show('保存中');
  env.tick(999);
  assert.equal(t.current?.msg, '保存中');
  env.tick(1);
  assert.equal(t.current, null);
  assert.equal(env.pendingTimers, 0);
});

test('弱网请求超时、回调不执行，提示也不残留', () => {
  const env = createVirtualEnv(0);
  const t = createToast({ duration: 3000, now: env.now, scheduler: env.scheduler });
  t.show('提交中');
  // 模拟请求一直 pending / 超时：管理器根本不接收请求信号，
  // 没有任何「成功回调里启动定时器」的路径。
  env.tick(3000);
  assert.equal(t.current, null);
  assert.equal(t.events.some((e) => e.type === 'dismiss' && e.reason === 'timeout'), true);
});

test('手动 tick 时钟契约仍然有效', () => {
  const c = clock();
  const t = createToast({ duration: 100, now: c.now });
  t.show('a');
  assert.equal(t.tick().advanced, false);
  c.tick(100);
  assert.equal(t.tick().advanced, true);
  assert.equal(t.current, null);
});

// —— 反馈修复：错误类打断当前提示立即显示 ——

test('错误提示打断在屏普通提示', () => {
  const env = createVirtualEnv(0);
  const t = createToast({ duration: 3000, now: env.now, scheduler: env.scheduler });
  t.show('普通提示');
  env.tick(1000);
  const r = t.show('出错了', 'error');
  assert.equal(r.shown, true);
  assert.equal(r.interrupted, true);
  assert.equal(r.replaced, '普通提示');
  assert.equal(t.current.msg, '出错了');
  assert.equal(t.current.kind, 'error');
  // 被打断的普通提示已曝光，不回队；等待队列不受影响（此处为空）
  assert.equal(t.pending, 0);
  const types = t.events.map((e) => e.type);
  assert.ok(types.includes('interrupt'));
});

test('错误提示支持 { kind } 参数与对象入参', () => {
  const t = createToast({});
  assert.equal(t.show('a').shown, true);
  const r1 = t.show('e1', { kind: 'error' });
  assert.equal(r1.interrupted, true);
  assert.equal(t.current.kind, 'error');
  const t2 = createToast({});
  t2.show({ msg: 'x', kind: 'critical' });
  assert.equal(t2.current.kind, 'critical');
});

test('队列满时错误仍立即显示，不排队', () => {
  const env = createVirtualEnv(0);
  const t = createToast({ duration: 3000, maxQueue: 1, now: env.now, scheduler: env.scheduler });
  t.show('A');
  t.show('B'); // 队列 1/1
  assert.equal(t.show('C').reason, 'queue_full');
  const err = t.show('E', 'error');
  assert.equal(err.shown, true);
  assert.equal(err.interrupted, true);
  assert.equal(t.current.msg, 'E');
  assert.equal(t.pending, 1); // B 仍在队列
  // 错误展示时长走完后，队列里的 B 正常晋升
  env.tick(3000);
  assert.equal(t.current.msg, 'B');
});

test('同名错误在屏时去重且不重置时长', () => {
  const env = createVirtualEnv(0);
  const t = createToast({ duration: 1000, now: env.now, scheduler: env.scheduler });
  t.show('网络超时', 'error');
  env.tick(500);
  const dup = t.show('网络超时', 'error');
  assert.equal(dup.reason, 'duplicate');
  env.tick(499);
  assert.equal(t.current?.msg, '网络超时'); // 仍在（出生于 t=0，t=999 < 1000）
  env.tick(1);
  assert.equal(t.current, null); // t=1000 准时关闭，重复调用没有续命
});

test('同名普通提示被同名错误优先级升级打断', () => {
  const t = createToast({});
  t.show('保存成功'); // 普通在屏
  const r = t.show('保存成功', 'error');
  assert.equal(r.reason, undefined);
  assert.equal(r.ok, true);
  assert.equal(r.interrupted, true);
  assert.equal(t.current.kind, 'error');
});

// —— 队列长度公式与溢出策略 ——

test('队列长度 = 可接受最大等待 ÷ 展示时长', () => {
  assert.equal(queueCapacityFor({ duration: 3000, maxAcceptableWaitMs: 9000 }), 3);
  assert.equal(queueCapacityFor({ duration: 2000, maxAcceptableWaitMs: 6000 }), 3);
  assert.equal(queueCapacityFor({ duration: 2000, maxAcceptableWaitMs: 8000 }), 4);
  assert.equal(TOAST_MAX_QUEUE, 3);
  assert.equal(TOAST_DURATION_MS, 3000);
  assert.equal(MAX_ACCEPTABLE_WAIT_MS, 9000);
  assert.throws(() => queueCapacityFor({ duration: 0 }), RangeError);
});

test('replace-oldest 策略丢弃最旧排队项', () => {
  const env = createVirtualEnv(0);
  const t = createToast({
    duration: 100, maxQueue: 2, overflow: 'replace-oldest',
    now: env.now, scheduler: env.scheduler,
  });
  t.show('A'); // 在屏
  t.show('B'); // 队列 [B]
  t.show('C'); // 队列 [B, C]
  const r = t.show('D'); // 满 → 替换最旧 B
  assert.equal(r.ok, true);
  assert.equal(r.replaced, 'B');
  assert.equal(t.queue.map((q) => q.msg).join(','), 'C,D');
  // 排水后展示顺序：A → C → D（B 被丢弃）
  env.tick(100); // A 到期 → C
  assert.equal(t.current.msg, 'C');
  env.tick(100); // C 到期 → D
  assert.equal(t.current.msg, 'D');
  env.tick(100);
  assert.equal(t.current, null);
});

test('clear 清空队列并关闭当前', () => {
  const t = createToast({});
  t.show('a');
  t.show('b');
  const r = t.clear();
  assert.equal(r.cleared, true);
  assert.equal(t.current, null);
  assert.equal(t.pending, 0);
});

test('非法配置抛错', () => {
  assert.throws(() => createToast({ duration: 0 }), RangeError);
  assert.throws(() => createToast({ maxQueue: -1 }), RangeError);
  assert.throws(() => createToast({ overflow: 'magic' }), RangeError);
});

