
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SNAPSHOT_VERSION,
  REQUIRED_STATE_FIELDS,
  DEFAULT_PAGE_STATE,
  capturePageState,
  restorePageState,
  createPageSession,
} from '../src/lifecycle.mjs';

test('保存内容就是筛选、滚动位置、已加载页数三项', () => {
  assert.deepEqual([...REQUIRED_STATE_FIELDS], ['filters', 'scrollTop', 'loadedPages']);
  const s = capturePageState({ filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 });
  assert.equal(s.v, SNAPSHOT_VERSION);
  assert.deepEqual(Object.keys(s).filter((k) => k !== 'v'), ['filters', 'scrollTop', 'loadedPages']);
});

test('筛选条件的键顺序不影响快照', () => {
  const a = capturePageState({ filters: { sort: 'new', status: 'open' } });
  const b = capturePageState({ filters: { status: 'open', sort: 'new' } });
  assert.deepEqual(a, b);
});

test('滚动位置与页数做边界处理', () => {
  const s = capturePageState({ scrollTop: -5, loadedPages: 0 });
  assert.equal(s.scrollTop, 0);
  assert.equal(s.loadedPages, 1);
});

test('恢复三项内容', () => {
  const snap = capturePageState({ filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 });
  const r = restorePageState(snap, { itemHeight: 50, total: 200 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.state, { filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 });
});

test('内容变短时滚动位置被夹住', () => {
  const snap = capturePageState({ scrollTop: 5000 });
  const r = restorePageState(snap, { itemHeight: 50, total: 5 });
  assert.equal(r.state.scrollTop, 249);
});

test('页数不超过总页数', () => {
  const snap = capturePageState({ loadedPages: 20 });
  const r = restorePageState(snap, { maxLoadedPages: 6 });
  assert.equal(r.state.loadedPages, 6);
});

test('缺失或版本不符的快照回默认态', () => {
  assert.equal(restorePageState(null).reason, 'missing');
  assert.deepEqual(restorePageState(null).state, { ...DEFAULT_PAGE_STATE, filters: {} });
  assert.equal(restorePageState({ v: 99 }).reason, 'version');
});

test('构造时可带快照：首次渲染即已还原', () => {
  const snap = capturePageState({ filters: { status: 'open' }, scrollTop: 640, loadedPages: 3 });
  let seen = null;
  const s = createPageSession({ snapshot: snap, render: (st) => { seen = st; } });
  const r = s.firstRender();
  assert.equal(r.restored, true);
  assert.equal(seen.filters.status, 'open');
  assert.equal(seen.scrollTop, 640);
  assert.equal(seen.loadedPages, 3);
});

test('渲染之后再 restore 被拒（否则会先闪默认列表）', () => {
  const s = createPageSession();
  s.firstRender();
  assert.equal(s.restore(capturePageState({ loadedPages: 2 })).reason, 'after_first_render');
});

test('首次渲染只能一次', () => {
  const s = createPageSession();
  assert.equal(s.firstRender().ok, true);
  assert.equal(s.firstRender().reason, 'already_rendered');
});

test('update 会反映到下一次捕获', () => {
  const s = createPageSession();
  s.update({ filters: { status: 'closed' }, scrollTop: 120, loadedPages: 4 });
  const snap = s.capture();
  assert.deepEqual(snap.filters, { status: 'closed' });
  assert.equal(snap.scrollTop, 120);
  assert.equal(snap.loadedPages, 4);
});

test('两个独立实例加载同一快照，结果完全一致', () => {
  const snap = capturePageState({ filters: { sort: 'new', status: 'open' }, scrollTop: 640, loadedPages: 3 });
  const a = createPageSession({ snapshot: snap });
  const b = createPageSession({ snapshot: snap });
  assert.deepEqual(a.state, b.state);
});

test('更新筛选时键顺序规范化', () => {
  const s = createPageSession();
  s.update({ filters: { sort: 'new', status: 'open' } });
  assert.deepEqual(Object.keys(s.state.filters), ['sort', 'status']);
});
