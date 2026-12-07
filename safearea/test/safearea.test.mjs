
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  insets, usable, rotate, needsScroll,
  insetCacheKey, isCacheFresh, conservativeDefault, containerPadding,
  fallbackOverhead, createInsetStore, buildReport, resolveFallback,
} from '../src/safearea.mjs';

test('有刘海顶部有内边距', () => {
  assert.equal(insets({ notch: true }).top, 44);
});
test('无刘海顶部为零', () => {
  assert.equal(insets({}).top, 0);
});
test('有home条底部有内边距', () => {
  assert.equal(insets({ homeBar: true }).bottom, 34);
});
test('可用高度扣安全区', () => {
  assert.equal(usable({ height: 800, notch: true, notchTop: 44 }).height, 756);
});
test('再扣键盘', () => {
  assert.equal(usable({ height: 800, notchTop: 44, notch: true }, 300).height, 456);
});
test('可用高度不为负', () => {
  assert.equal(usable({ height: 100, notch: true, notchTop: 400 }).height, 0);
});
test('竖屏刘海在顶', () => {
  assert.equal(rotate({ notch: true }, false).top, 44);
});
test('横屏刘海在左', () => {
  assert.equal(rotate({ notch: true }, true).left, 44);
});
test('横屏顶部为零', () => {
  assert.equal(rotate({ notch: true }, true).top, 0);
});
test('高度不足要滚动', () => {
  assert.equal(needsScroll(100).scroll, true);
});
test('高度够不滚动', () => {
  assert.equal(needsScroll(500).scroll, false);
});

// 键必须带系统版本：型号相同版本不同就是两条缓存
test('缓存键带型号与系统版本', () => {
  assert.equal(insetCacheKey('M1', '14.0'), 'M1@14.0');
  assert.notEqual(insetCacheKey('M1', '14.0'), insetCacheKey('M1', '15.0'));
});
test('版本字符串相等才命中', () => {
  const entry = { osVersion: '14.0', insets: { top: 1 } };
  assert.equal(isCacheFresh(entry, '14.0'), true);
  assert.equal(isCacheFresh(entry, '15.0'), false);
  assert.equal(isCacheFresh(null, '14.0'), false);
});

test('保守默认四边逐边取最大', () => {
  const d = conservativeDefault([
    { top: 44, bottom: 10, left: 0, right: 0 },
    { top: 20, bottom: 34, left: 30, right: 5 },
  ]);
  assert.deepEqual(d, { top: 44, right: 5, bottom: 34, left: 30 });
});
test('无机型数据时保守默认为全零', () => {
  assert.deepEqual(conservativeDefault(), { top: 0, right: 0, bottom: 0, left: 0 });
});

test('内边距上下加顶部底部左右加横向', () => {
  const p = containerPadding({ top: 44, bottom: 34, left: 12, right: 8 });
  assert.equal(p.paddingTop, 44);
  assert.equal(p.paddingBottom, 34);
  assert.equal(p.vertical, 78);
  assert.equal(p.horizontal, 20);
});

test('空白差值为默认减实际且不为负', () => {
  const o = fallbackOverhead(
    { top: 24, right: 0, bottom: 20, left: 0 },
    { top: 44, right: 5, bottom: 34, left: 30 },
  );
  assert.equal(o.top, 20);
  assert.equal(o.right, 5);
  assert.equal(o.bottom, 14);
  assert.equal(o.left, 30);
  assert.equal(o.avg, (20 + 5 + 14 + 30) / 4);
});

function memStore() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    keys: () => [...m.keys()],
  };
}

test('命中缓存不读系统接口', () => {
  const store = createInsetStore({ storage: memStore() });
  store.put('M1', '14.0', { top: 44, bottom: 34, left: 0, right: 0 });
  let called = 0;
  const r = store.bootstrap('M1', '14.0', () => { called++; return null; });
  assert.equal(r.source, 'cache');
  assert.equal(r.insets.top, 44);
  assert.equal(called, 0);
});

test('系统升级版本变了缓存失效并重新读', () => {
  const store = createInsetStore({ storage: memStore() });
  store.put('M1', '14.0', { top: 20, bottom: 10, left: 0, right: 0 });
  const r = store.bootstrap('M1', '15.0', () => ({ top: 60, bottom: 50, left: 0, right: 0 }));
  assert.equal(r.source, 'system');
  assert.equal(r.insets.bottom, 50);
  // 新值回写后按新版本键独立命中，旧键不被覆盖
  assert.equal(store.bootstrap('M1', '15.0', () => null).source, 'cache');
  assert.equal(store.entries().length, 2);
});

test('读在渲染前：系统也读不到时用保守默认', () => {
  const fallback = { top: 44, bottom: 34, left: 30, right: 5 };
  const store = createInsetStore({ storage: memStore(), fallback });
  const r = store.bootstrap('M2', '15.0', () => null);
  assert.equal(r.source, 'fallback');
  assert.deepEqual(r.insets, fallback);
});

test('读系统抛错同样回落保守默认', () => {
  const fallback = { top: 44, bottom: 34, left: 0, right: 0 };
  const store = createInsetStore({ storage: memStore(), fallback });
  const r = store.bootstrap('M2', '15.0', () => { throw new Error('boom'); });
  assert.equal(r.source, 'fallback');
});

test('同一份设备参数重放两次内边距一致', () => {
  const store = createInsetStore({ storage: memStore() });
  const sys = () => ({ top: 44, bottom: 34, left: 0, right: 0 });
  const first = store.bootstrap('M1', '14.0', sys).insets;
  const second = store.bootstrap('M1', '14.0', sys).insets;
  assert.deepEqual(containerPadding(first), containerPadding(second));
});

test('损坏缓存按未命中处理', () => {
  const storage = memStore();
  storage.setItem('M1@14.0', '{broken');
  const store = createInsetStore({ storage });
  const r = store.bootstrap('M1', '14.0', () => ({ top: 1, bottom: 1, left: 0, right: 0 }));
  assert.equal(r.source, 'system');
});

test('超过三十天未使用的缓存被清理', () => {
  let t = 1_000_000;
  const store = createInsetStore({ storage: memStore(), now: () => t });
  store.put('M1', '14.0', { top: 1, bottom: 1, left: 0, right: 0 });
  t += 31 * 24 * 60 * 60 * 1000;
  const removed = store.evictStale();
  assert.equal(removed.length, 1);
  assert.equal(store.entries().length, 0);
});

test('命中会刷新最后使用时间不被误清', () => {
  let t = 0;
  const store = createInsetStore({ storage: memStore(), now: () => t });
  store.put('M1', '14.0', { top: 1, bottom: 1, left: 0, right: 0 });
  t += 20 * 24 * 60 * 60 * 1000;
  store.bootstrap('M1', '14.0', () => null); // 命中刷新
  t += 20 * 24 * 60 * 60 * 1000;
  assert.deepEqual(store.evictStale(), []);
});

test('回传统计按四元组聚分布', () => {
  const rep = buildReport([
    { model: 'M1', insets: { top: 44, bottom: 34, left: 0, right: 0 } },
    { model: 'M2', insets: { top: 44, bottom: 34, left: 0, right: 0 } },
    { model: 'M3', insets: { top: 20, bottom: 10, left: 0, right: 0 } },
  ]);
  assert.equal(rep.samples, 3);
  const top = rep.distribution.find((d) => d.count === 2);
  assert.ok(top);
});

test('默认值服务端适配表优先本地保守默认兜底', () => {
  const local = { top: 44, bottom: 34, left: 0, right: 0 };
  const r1 = resolveFallback({ remoteTable: { M1: { top: 60, bottom: 50, left: 0, right: 0 } }, model: 'M1', local });
  assert.equal(r1.source, 'remote');
  assert.equal(r1.insets.top, 60);
  const r2 = resolveFallback({ remoteTable: {}, model: 'M2', local });
  assert.equal(r2.source, 'local');
  assert.deepEqual(r2.insets, local);
});

test('适配表可按通配机型兜底', () => {
  const r = resolveFallback({ remoteTable: { '*': { top: 9, bottom: 9, left: 0, right: 0 } }, model: 'MX', local: { top: 1, bottom: 1, left: 0, right: 0 } });
  assert.equal(r.source, 'remote');
  assert.equal(r.insets.top, 9);
});
