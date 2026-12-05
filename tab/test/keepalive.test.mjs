
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  averageDwell,
  windowedDwell,
  keepAliveCount,
  keepAliveSet,
  pressureFromSamples,
  pressureFromRatio,
  decideKeepAlive,
  keepAliveMemory,
} from '../src/keepalive.mjs';
import { KEEPALIVE_LIMITS } from '../src/constants.mjs';

const switches = [
  { session: 0, from: 1, to: 3 },
  { session: 0, from: 3, to: 5 },
  { session: 0, from: 5, to: 3 }, // 来回跳只算一页
  { session: 1, from: 7, to: 8 },
];

test('平均停留按会话去重计数', () => {
  // session 0 涉及 1/3/5 共 3 页；session 1 涉及 7/8 共 2 页
  assert.equal(averageDwell(switches), 2.5);
});

test('没有 session 标记时退化为整段不同页数', () => {
  assert.equal(averageDwell([{ from: 1, to: 2 }, { from: 2, to: 3 }]), 3);
});

test('空 trace 平均停留为 0', () => {
  assert.equal(averageDwell([]), 0);
});

test('窗口口径的平均停留', () => {
  const s = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ from: i, to: i + 1 }));
  assert.ok(windowedDwell(s, 4) > 1);
  assert.equal(windowedDwell([], 8), 0);
});

test('保活数量按平均停留定出，不写死 2', () => {
  assert.equal(keepAliveCount({ averageDwellPages: 5, pressure: 'medium' }), 5);
  assert.equal(keepAliveCount({ averageDwellPages: 4.6, pressure: 'medium' }), 5);
  assert.equal(keepAliveCount({ averageDwellPages: 3.4, pressure: 'medium' }), 3);
});

test('内存压力动态调整：低放宽、高收紧、告急只留当前页', () => {
  assert.equal(keepAliveCount({ averageDwellPages: 5, pressure: 'low' }), 7);
  assert.equal(keepAliveCount({ averageDwellPages: 5, pressure: 'medium' }), 5);
  assert.equal(keepAliveCount({ averageDwellPages: 5, pressure: 'high' }), 3);
  assert.equal(keepAliveCount({ averageDwellPages: 5, pressure: 'critical' }), 1);
});

test('至少保活当前页', () => {
  assert.equal(keepAliveCount({ averageDwellPages: 0, pressure: 'high' }), 1);
});

test('不会超过打开的标签页数', () => {
  assert.equal(keepAliveCount({ averageDwellPages: 6, pressure: 'low', tabCount: 3 }), 3);
});

test('无限保活的硬顶：不超过绝对上限', () => {
  assert.equal(keepAliveCount({ averageDwellPages: 10, pressure: 'low' }), KEEPALIVE_LIMITS.maxKeepAlive);
  assert.equal(keepAliveCount({ averageDwellPages: 99, pressure: 'low', tabCount: 10 }), 8);
});

test('保活集合：最近使用优先，当前页必留', () => {
  const r = keepAliveSet({ pages: [1, 2, 3, 4], current: 2, capacity: 2 });
  assert.deepEqual([...r.keep].sort(), [2, 4]);
  assert.deepEqual(r.evict, [1, 3]);
  assert.equal(r.capacity, 2);
});

test('当前页不在访问列表里也能被保留', () => {
  const r = keepAliveSet({ pages: [1, 2], current: 9, capacity: 1 });
  assert.deepEqual(r.keep, [9]);
});

test('压力档位由超过高水位的采样比例定出', () => {
  assert.equal(pressureFromRatio(0), 'low');
  assert.equal(pressureFromRatio(0.3), 'medium');
  assert.equal(pressureFromRatio(0.6), 'high');
  assert.equal(pressureFromRatio(0.9), 'critical');
  assert.equal(pressureFromSamples([]), 'low');
  assert.equal(pressureFromSamples([{ used: 90, limit: 100 }, { used: 90, limit: 100 }]), 'critical');
  assert.equal(pressureFromSamples([{ used: 10, limit: 100 }, { used: 20, limit: 100 }]), 'low');
});

test('decideKeepAlive 一步到位', () => {
  const r = decideKeepAlive(switches, { pressure: 'medium' });
  assert.equal(r.dwellPages, 2.5);
  assert.equal(r.keepAlive, 3); // round(2.5) = 3
  assert.equal(r.method, 'session');
});

test('保活内存对照：固定 2 vs 按停留 vs 无限', () => {
  assert.equal(keepAliveMemory(2).bytes, 12 * 1024 * 1024);
  assert.equal(keepAliveMemory(8).bytes, 48 * 1024 * 1024);
});

test('未知压力档位按中等处理', () => {
  assert.equal(keepAliveCount({ averageDwellPages: 4, pressure: 'weird' }), 4);
});
