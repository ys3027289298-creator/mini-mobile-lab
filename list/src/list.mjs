
// 长列表：视口内索引、滚动位置恢复、复用池
export function visibleRange({ itemHeight, viewportHeight, scrollTop, overscan = 2, total }) {
  if (!(itemHeight > 0) || total < 0) return { start: 0, end: 0 };
  const first = Math.floor(scrollTop / itemHeight);
  const count = Math.ceil(viewportHeight / itemHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(total, first + count + overscan);
  return { start, end: Math.max(start, end) };
}

// 滚动位置恢复：内容变短时要夹住，否则会停在空白处
export function restoreOffset(saved, { itemHeight, total }) {
  if (!(itemHeight > 0) || total <= 0) return 0;
  const max = Math.max(0, total * itemHeight - 1);
  return Math.min(max, Math.max(0, saved ?? 0));
}

// ---------------------------------------------------------------------------
// 滚动位置保存 / 恢复
//
// 三个关键数（来源与容差见 README）：
// 1. 保存「锚点 key + correction」而不是裸偏移：correction 是视口顶端进入
//    锚点项内部的像素数（0 <= correction < 锚点高）。恢复时 scrollTop =
//    新布局里锚点的 top + correction，插入/删除锚点上方的内容都不影响。
// 2. 刷新后按 key 重新定位；只有 key 不存在才走删除分支。候选策略
//    （offset / anchor / anchor+correction）各算一次恢复后的错位距离，
//    按距离排序取最小，距离相同按固定优先级，保证重放结果一致。
// 3. 锚点被删时按锚点在原列表中的位置选邻居：EDGE_FRACTION=0.2 内取后一项，
//    末尾 20% 取前一项，中间按最近一次滚动方向；邻居也缺失时沿保存的
//    一屏邻居窗口（NEIGHBOR_WINDOW_SCREENS）向外找，最多 NEIGHBOR_WINDOW_MAX 项。
// ---------------------------------------------------------------------------

export const EDGE_FRACTION = 0.2;
export const NEIGHBOR_WINDOW_SCREENS = 1;
export const NEIGHBOR_WINDOW_MAX = 64;
export const RESTORE_STRATEGIES = ['offset', 'anchor+correction', 'anchor'];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// key 的默认口径：对象取 key / id / _key，原始值自身即 key
export function defaultKeyOf(item) {
  if (item == null || typeof item !== 'object') return item;
  return item.key ?? item.id ?? item._key;
}

// 行高的默认口径：显式 height/h 优先，否则用统一 itemHeight
export function defaultHeightOf(item, itemHeight, fallback) {
  if (typeof item === 'number') return item;
  const h = item?.height ?? item?.h ?? item?.itemHeight;
  const n = Number(h);
  if (Number.isFinite(n) && n > 0) return n;
  return fallback !== undefined ? fallback : Number(itemHeight) || 0;
}

// 把方向参数统一成 -1（向上/看更早的项）| 0（静止）| 1（向下/看更晚的项）
export function normalizeDirection(direction) {
  if (typeof direction === 'number') return Math.sign(direction) || 0;
  if (direction === 'down' || direction === 'next') return 1;
  if (direction === 'up' || direction === 'prev') return -1;
  return 0;
}

// 一次性量出所有项的 top / 高度 / key→index。key 重复时取第一次出现，
// 保证同一份数据无论枚举多少次，定位结果都相同。
export function measureItems(items, { keyOf = defaultKeyOf, heightOf, itemHeight } = {}) {
  const list = Array.isArray(items) ? items : [];
  const heightsOf = heightOf ?? ((item, _, fb) => defaultHeightOf(item, itemHeight, fb));
  const tops = new Array(list.length);
  const heights = new Array(list.length);
  const index = new Map();
  let totalHeight = 0;
  for (let i = 0; i < list.length; i++) {
    tops[i] = totalHeight;
    const h = Math.max(0, Number(heightsOf(list[i], itemHeight, 0)) || 0);
    heights[i] = h;
    totalHeight += h;
    const k = keyOf(list[i]);
    if (!index.has(k)) index.set(k, i);
  }
  return { items: list, tops, heights, totalHeight, index };
}

// 取锚点前后各一屏的 key（最近的在前），用于锚点或直接邻居被批量删除时向外找。
// 有上限，状态大小只跟视口内项数有关，不随列表长度增长。
function collectNeighborKeys(layout, anchorIndex, viewportHeight, max) {
  const before = [];
  const after = [];
  const target = viewportHeight > 0 ? viewportHeight : 1;
  let acc = 0;
  for (let i = anchorIndex - 1; i >= 0 && acc < target && before.length < max; i--) {
    before.push(defaultKeyOf(layout.items[i]));
    acc += layout.heights[i];
  }
  acc = 0;
  for (let i = anchorIndex + 1; i < layout.items.length && acc < target && after.length < max; i++) {
    after.push(defaultKeyOf(layout.items[i]));
    acc += layout.heights[i];
  }
  return { before, after };
}

// 找 scrollTop 落在哪一项：最后一个 top <= scrollTop 的项。
// 二分而不是线性扫，长列表在滚动回调里也能用。
function findAnchorIndex(tops, scrollTop) {
  let lo = 0;
  let hi = tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid] <= scrollTop) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// 离开列表时保存。offset 作为兜底也一并存下，恢复时参与错位比较。
export function capturePosition(items, {
  scrollTop = 0,
  viewportHeight = 0,
  keyOf = defaultKeyOf,
  heightOf,
  itemHeight,
  direction = 0,
  neighborWindowScreens = NEIGHBOR_WINDOW_SCREENS,
  neighborWindowMax = NEIGHBOR_WINDOW_MAX,
} = {}) {
  const layout = measureItems(items, { keyOf, heightOf, itemHeight });
  const maxScroll = Math.max(0, layout.totalHeight - viewportHeight);
  const top = clamp(Number(scrollTop) || 0, 0, maxScroll);
  const base = {
    version: 1,
    offset: top,
    viewportHeight,
    total: layout.items.length,
    totalHeight: layout.totalHeight,
    direction: normalizeDirection(direction),
    anchor: null,
    prevKey: null,
    nextKey: null,
    neighborKeysBefore: [],
    neighborKeysAfter: [],
  };
  if (!layout.items.length || layout.totalHeight <= 0) return base;

  const i = findAnchorIndex(layout.tops, top);
  const key = defaultKeyOf(layout.items[i]);
  const correction = top - layout.tops[i];
  const windowPx = Math.max(0, viewportHeight) * Math.max(0, neighborWindowScreens);
  const { before, after } = collectNeighborKeys(layout, i, windowPx, neighborWindowMax);
  return {
    ...base,
    anchor: {
      key,
      index: i,
      top: layout.tops[i],
      height: layout.heights[i],
      correction,
    },
    prevKey: before[0] ?? null,
    nextKey: after[0] ?? null,
    neighborKeysBefore: before,
    neighborKeysAfter: after,
  };
}

// 锚点被删时的邻居方向。位置由「该项在列表中的位置」定出：
// 前 20% 取后一项（用户还在往下读，后一项更稳）；后 20% 取前一项；
// 中间按原滚动方向；没有滚动方向时按离中线远近定，确定性默认。
export function pickNeighborDirection(saved, { edgeFraction = EDGE_FRACTION } = {}) {
  const total = Math.max(0, Number(saved?.total ?? 0));
  const index = Math.max(0, Number(saved?.anchor?.index ?? saved?.index ?? 0));
  const ratio = total > 1 ? index / (total - 1) : 0;
  const edge = clamp(Number(edgeFraction) || 0, 0, 0.5);
  if (ratio < edge) return 'next';
  if (ratio > 1 - edge) return 'prev';
  const dir = normalizeDirection(saved?.direction ?? 0);
  if (dir > 0) return 'next';
  if (dir < 0) return 'prev';
  return ratio <= 0.5 ? 'next' : 'prev';
}

function firstPresent(layout, keys) {
  for (const key of keys ?? []) {
    const i = layout.index.get(key);
    if (i !== undefined) return i;
  }
  return undefined;
}

// 锚点存活时，三个候选策略各算一次「恢复后视口内容与期望位置的错位距离」：
// - offset：直接回到旧偏移；若锚点上方有插入/删除，会落到别的项上。
// - anchor：按 key 把锚点顶对齐视口顶；丢掉 correction，错位为 correction。
// - anchor+correction：按 key 定位再补回 correction，锚点存活时为 0。
// 期望位置取 anchor+correction 的目标（相对语义最准）。返回值按
// (错位, 固定优先级) 排序，排序键完全由输入决定。
export function restoreCandidates(saved, items, {
  keyOf = defaultKeyOf,
  heightOf,
  itemHeight,
  viewportHeight = saved?.viewportHeight ?? 0,
} = {}) {
  const layout = measureItems(items, { keyOf, heightOf, itemHeight });
  const key = saved?.anchor?.key ?? saved?.key;
  const anchorIndex = key == null ? undefined : layout.index.get(key);
  if (anchorIndex === undefined || !layout.items.length) return [];
  const maxScroll = Math.max(0, layout.totalHeight - viewportHeight);
  const correction = Math.max(0, Number(saved?.anchor?.correction ?? saved?.correction) || 0);
  const ideal = clamp(layout.tops[anchorIndex] + correction, 0, maxScroll);
  const raw = {
    'anchor+correction': layout.tops[anchorIndex] + correction,
    anchor: layout.tops[anchorIndex],
    offset: clamp(Number(saved?.offset ?? saved?.scrollTop) || 0, 0, maxScroll),
  };
  return RESTORE_STRATEGIES
    .map((strategy) => {
      const scrollTop = clamp(raw[strategy], 0, maxScroll);
      return {
        strategy,
        scrollTop,
        error: Math.abs(scrollTop - ideal),
      };
    })
    .sort((a, b) => a.error - b.error || RESTORE_STRATEGIES.indexOf(a.strategy) - RESTORE_STRATEGIES.indexOf(b.strategy));
}

// 恢复滚动位置。默认 auto：锚点 key 存活时按候选错位距离取最小；
// 锚点被删时按邻居规则选取；邻居也都没了才退回旧 index / offset。
// 同一份 saved + 同一份 items 重放，返回值逐字段相同。
export function restorePosition(saved, items, {
  keyOf = defaultKeyOf,
  heightOf,
  itemHeight,
  viewportHeight = saved?.viewportHeight ?? 0,
  edgeFraction = EDGE_FRACTION,
  strategy = 'auto',
} = {}) {
  const layout = measureItems(items, { keyOf, heightOf, itemHeight });
  const maxScroll = Math.max(0, layout.totalHeight - viewportHeight);
  const clampTop = (v) => clamp(v, 0, maxScroll);
  if (!saved || !layout.items.length || layout.totalHeight <= 0) {
    return { scrollTop: 0, via: 'top', key: null, direction: null, deleted: false, error: 0, candidates: [] };
  }

  const candidates = restoreCandidates(saved, items, { keyOf, heightOf, itemHeight, viewportHeight });
  const anchorAlive = candidates.length > 0;

  if (anchorAlive) {
    const forced = strategy !== 'auto' && candidates.some((c) => c.strategy === strategy)
      ? candidates.find((c) => c.strategy === strategy)
      : null;
    const chosen = forced ?? candidates[0];
    return {
      scrollTop: chosen.scrollTop,
      via: chosen.strategy,
      key: saved?.anchor?.key ?? saved?.key ?? null,
      direction: null,
      deleted: false,
      error: chosen.error,
      candidates,
    };
  }

  // 锚点已被删：先按位置/方向决定看后一项还是前一项。
  const wanted = pickNeighborDirection(saved, { edgeFraction });
  const correction = Math.max(0, Number(saved?.anchor?.correction ?? saved?.correction) || 0);
  const beforeKeys = saved?.neighborKeysBefore ?? (saved?.prevKey != null ? [saved.prevKey] : []);
  const afterKeys = saved?.neighborKeysAfter ?? (saved?.nextKey != null ? [saved.nextKey] : []);

  const place = (i, direction) => {
    const h = layout.heights[i] ?? 0;
    const keep = Math.max(0, Math.min(correction, Math.max(0, h - 1)));
    return {
      scrollTop: clampTop(layout.tops[i] + keep),
      via: direction === 'next' ? 'neighbor-next' : 'neighbor-prev',
      key: defaultKeyOf(layout.items[i]),
      direction,
      deleted: true,
      error: 0,
      candidates: [],
    };
  };

  for (const direction of wanted === 'next' ? ['next', 'prev'] : ['prev', 'next']) {
    const i = firstPresent(layout, direction === 'next' ? afterKeys : beforeKeys);
    if (i !== undefined) return place(i, direction);
  }

  // 邻居窗口里的 key 也没了（整段被批量删除）：用旧 index 夹到当前列表。
  const fallback = clamp(Math.max(0, Number(saved?.anchor?.index ?? saved?.index) || 0), 0, layout.items.length - 1);
  const out = place(fallback, wanted);
  return { ...out, via: 'index', error: 0 };
}

// 复用池：按 key 保留实例，超出容量淘汰最久未用
export function createReusePool({ capacity = 10 } = {}) {
  const map = new Map();
  const order = [];
  return {
    get(key, factory) {
      if (map.has(key)) {
        const i = order.indexOf(key);
        if (i >= 0) order.splice(i, 1);
        order.push(key);
        return map.get(key);
      }
      if (map.size >= capacity) {
        const evict = order.shift();
        map.delete(evict);
      }
      const v = factory();
      map.set(key, v); order.push(key);
      return v;
    },
    size() { return map.size; },
    keys() { return [...order]; },
  };
}
