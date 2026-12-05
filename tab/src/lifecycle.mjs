
// 页面生命周期：后台页面被回收后，重建时要在首次渲染前还原状态。
// 只保存三样东西：筛选条件、滚动位置、已加载的页数（再加载更多时要按页数扩）。
import { canonicalClone, canonicalize } from './canonical.mjs';

export const SNAPSHOT_VERSION = 1;
export const REQUIRED_STATE_FIELDS = Object.freeze(['filters', 'scrollTop', 'loadedPages']);
export const DEFAULT_PAGE_STATE = Object.freeze({ filters: {}, scrollTop: 0, loadedPages: 1 });

function intAtLeast(v, floor, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(floor, Math.floor(n));
}

function normalizeFilters(filters) {
  const c = canonicalize(filters ?? {});
  return c !== null && typeof c === 'object' && !Array.isArray(c) ? c : {};
}

// 状态快照：字段就是 REQUIRED_STATE_FIELDS 这三项，外加版本号用于拒绝旧格式。
export function capturePageState({ filters = {}, scrollTop = 0, loadedPages = 1 } = {}) {
  return {
    v: SNAPSHOT_VERSION,
    filters: normalizeFilters(filters),
    scrollTop: intAtLeast(scrollTop, 0, 0),
    loadedPages: intAtLeast(loadedPages, 1, 1),
  };
}

export function snapshotBytes(snapshot) {
  return new TextEncoder().encode(JSON.stringify(snapshot)).length;
}

// 恢复：内容变短时滚动位置要夹住，页数不能超过当前已知的总页数。
export function restorePageState(snapshot, { itemHeight = 0, total = 0, maxLoadedPages = Infinity } = {}) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { ok: false, reason: 'missing', state: { ...DEFAULT_PAGE_STATE } };
  }
  if (snapshot.v !== SNAPSHOT_VERSION) {
    return { ok: false, reason: 'version', state: { ...DEFAULT_PAGE_STATE } };
  }

  let scrollTop = intAtLeast(snapshot.scrollTop, 0, 0);
  if (Number.isFinite(itemHeight) && itemHeight > 0 && Number.isFinite(total) && total >= 0) {
    const maxOffset = Math.max(0, total * itemHeight - 1);
    scrollTop = Math.min(maxOffset, scrollTop);
  }

  let loadedPages = intAtLeast(snapshot.loadedPages, 1, 1);
  if (Number.isFinite(maxLoadedPages) && maxLoadedPages > 0) {
    loadedPages = Math.max(1, Math.min(Math.floor(maxLoadedPages), loadedPages));
  }

  return {
    ok: true,
    state: {
      filters: normalizeFilters(snapshot.filters),
      scrollTop,
      loadedPages,
    },
  };
}

// 页面会话状态机：created →（还原）→ rendered。
// restore() 只允许发生在首次渲染前；渲染之后再恢复会先闪一下默认列表，直接拒绝。
export function createPageSession({ snapshot = null, render = null, itemHeight, total, maxLoadedPages } = {}) {
  let phase = 'created';
  let state = { filters: {}, scrollTop: 0, loadedPages: 1 };
  let restoredFromSnapshot = false;
  let renderCount = 0;
  let restoreError = null;

  const options = () => ({ itemHeight, total, maxLoadedPages });
  const apply = (snap) => {
    const r = restorePageState(snap, options());
    if (!r.ok) return r;
    state = { ...r.state };
    restoredFromSnapshot = true;
    return { ok: true, state: { ...state } };
  };

  if (snapshot) {
    const r = apply(snapshot);
    if (!r.ok) restoreError = r.reason;
  }

  const exposed = () => ({ ...state, filters: canonicalClone(state.filters) });

  return {
    get phase() { return phase; },
    get state() { return exposed(); },
    get restored() { return restoredFromSnapshot; },
    get restoreError() { return restoreError; },
    get renderCount() { return renderCount; },

    // 显式恢复：只在 created 阶段允许。调用方应在任何渲染之前调用。
    restore(snap) {
      if (phase !== 'created') return { ok: false, reason: 'after_first_render' };
      const r = apply(snap);
      if (!r.ok) return r;
      restoreError = null;
      return r;
    },

    firstRender(extra = {}) {
      if (phase !== 'created') return { ok: false, reason: 'already_rendered' };
      phase = 'rendered';
      renderCount += 1;
      const view = { ...state, ...extra };
      if (render) render(view);
      return { ok: true, restored: restoredFromSnapshot, renderCount };
    },

    update(patch = {}) {
      if (patch.filters !== undefined) state.filters = normalizeFilters(patch.filters);
      if (patch.scrollTop !== undefined) state.scrollTop = intAtLeast(patch.scrollTop, 0, state.scrollTop);
      if (patch.loadedPages !== undefined) state.loadedPages = intAtLeast(patch.loadedPages, 1, state.loadedPages);
      return exposed();
    },

    capture() { return capturePageState(state); },
  };
}
