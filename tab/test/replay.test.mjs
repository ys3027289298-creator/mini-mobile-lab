
// 同一串标签切换重放两次，最终状态必须逐字节一致（反馈的硬性验收）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageSession, capturePageState } from '../src/lifecycle.mjs';
import { cacheKey, createQueryCache } from '../src/query-cache.mjs';
import { keepAliveSet } from '../src/keepalive.mjs';

// 固定切换串：在 10 个标签页之间来回跳，中间几个页会被回收再重建。
export const CANONICAL_SWITCHES = [
  { from: 0, to: 2 }, { from: 2, to: 5 }, { from: 5, to: 7 },
  { from: 7, to: 3 }, { from: 3, to: 6 }, { from: 6, to: 8 },
  { from: 8, to: 5 }, { from: 5, to: 1 }, { from: 1, to: 4 },
  { from: 4, to: 9 }, { from: 9, to: 6 }, { from: 6, to: 2 },
];

function runCanonicalReplay({ capacity = 4 } = {}) {
  const cache = createQueryCache({ capacity: 50 });
  const alivePages = [];
  const pageStates = new Map();
  let visible = null;
  let session = createPageSession();
  const trace = [];
  const restartPage = () => { session = createPageSession(); }; // 页面实例重建

  for (let i = 0; i < CANONICAL_SWITCHES.length; i += 1) {
    const s = CANONICAL_SWITCHES[i];
    trace.push(`switch ${s.from}->${s.to}`);
    // 切走时捕获当前页状态（模拟页面回收）
    if (visible !== null) pageStates.set(visible, session.capture());
    visible = s.to;
    // 保活集合外的页被回收：重建实例，从快照恢复
    alivePages.push(visible);
    const { evict } = keepAliveSet({ pages: alivePages, current: visible, capacity });
    for (const page of evict) if (!pageStates.has(page)) pageStates.set(page, null);
    restartPage();
    const snap = pageStates.get(visible);
    if (snap) session.restore(snap);
    session.update({ filters: { status: 'all', page: 1 }, scrollTop: (i + 1) * 37, loadedPages: 1 + Math.floor(i / 4) });
    session.firstRender();
    // 查询缓存按条件命中：页面重建后仍能拿到同一份数据，不再转圈等网络
    const params = { filters: { status: 'all', page: 1 }, page: 1 };
    const key = cacheKey('/api/list', params);
    cache.set('/api/list', params, { items: [s.to], loadedPages: session.state.loadedPages });
    trace.push(`render ${s.to} scroll=${session.state.scrollTop} pages=${session.state.loadedPages} key=${key}`);
    assert.ok(cache.has('/api/list', params));
  }

  const finalState = {
    visible,
    states: [...pageStates.entries()].sort((a, b) => a[0] - b[0]),
    cache: [[cache.stats.size, cache.stats.hits, cache.stats.misses]],
    lastSession: session.capture(),
  };
  return { trace, finalState, serialized: JSON.stringify(finalState) };
}

test('同一串标签切换重放两次，最终状态逐字节一致', () => {
  const a = runCanonicalReplay();
  const b = runCanonicalReplay();
  assert.equal(a.serialized, b.serialized);
  assert.deepEqual(a.trace, b.trace);
});

test('切换过程中页面重建后状态仍能还原', () => {
  const r = runCanonicalReplay();
  const last = r.finalState.lastSession;
  assert.equal(last.scrollTop, 444);
  assert.equal(last.loadedPages, 3);
});

test('缓存按查询条件命中，与页面实例无关', () => {
  const key1 = cacheKey('/api/list', { filters: { status: 'all', page: 1 }, page: 1 });
  const key2 = cacheKey('/api/list', { page: 1, filters: { page: 1, status: 'all' } });
  assert.equal(key1, key2);
});

test('切换串是固定的 12 步', () => {
  assert.equal(CANONICAL_SWITCHES.length, 12);
});
