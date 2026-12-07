
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pattern, total, supportsPattern, fallback, throttle,
  throttleByPriority, dropRate, shouldVibrate, createCounter,
} from '../src/vibrate.mjs';

test('点击是单段', () => {
  assert.equal(pattern('tap').length, 1);
});
test('未知类型给默认', () => {
  assert.deepEqual(pattern('zzz'), [10]);
});
test('错误是三段', () => {
  assert.equal(pattern('error').filter((_, i) => i % 2 === 0).length, 3);
});
test('总时长只算震段', () => {
  assert.equal(total([20, 60, 20]), 40);
});
test('单段总时长', () => {
  assert.equal(total([200]), 200);
});

test('低版本不支持自定义模式', () => {
  assert.equal(supportsPattern(23), false);
  assert.equal(supportsPattern(26), true);
});
test('不支持时降级成单次长震', () => {
  assert.deepEqual(fallback(false).pattern, [200]);
});
test('支持时不降级', () => {
  assert.equal(fallback(true), null);
});

test('超频被节流', () => {
  assert.equal(throttle([0, 10, 20, 30, 40, 50, 60]).length, 5);
});
test('不同窗口都保留', () => {
  assert.equal(throttle([0, 2000]).length, 2);
});

test('高优先事件不参与节流', () => {
  const events = [
    ...Array.from({ length: 20 }, (_, i) => ({ t: i * 10, level: 'low' })),
    { t: 5, level: 'high' },
    { t: 6, level: 'high' },
  ];
  const { kept, dropped } = throttleByPriority(events);
  assert.equal(kept.filter((e) => e.level === 'high').length, 2);
  assert.equal(dropped, 20 - kept.filter((e) => e.level === 'low').length);
});
test('低优先挤不掉高优先', () => {
  const events = [
    ...Array.from({ length: 10 }, (_, i) => ({ t: i * 10, level: 'low' })),
    { t: 99, level: 'high' },
  ];
  const { kept } = throttleByPriority(events);
  assert.ok(kept.some((e) => e.level === 'high'));
});
test('同一告警重放两次结果一致', () => {
  const events = Array.from({ length: 30 }, (_, i) => ({
    t: i * 40,
    level: i % 7 === 0 ? 'high' : 'low',
  }));
  assert.deepEqual(throttleByPriority(events), throttleByPriority(events));
});
test('丢弃率可算', () => {
  assert.equal(dropRate(11, 100), 0.11);
  assert.equal(dropRate(0, 0), 0);
});

test('静音只关声音不关震动', () => {
  assert.equal(shouldVibrate({ vibrate: true, sound: false }), true);
  assert.equal(shouldVibrate({ vibrate: false, sound: true }), false);
});

const memStore = () => {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), map: m };
};

test('计数合并落盘', () => {
  const store = memStore();
  const c = createCounter({ store, flushEvery: 3 });
  c.bump(); c.bump();
  assert.equal(store.get('vibrate.count'), undefined);
  c.bump();
  assert.equal(store.get('vibrate.count'), 3);
});
test('回收后计数从盘上恢复', () => {
  const store = memStore();
  const c1 = createCounter({ store, flushEvery: 100 });
  c1.bump(); c1.bump();
  c1.flush();
  const c2 = createCounter({ store, flushEvery: 100 });
  assert.equal(c2.count(), 2);
  c2.bump();
  assert.equal(c2.count(), 3);
});
