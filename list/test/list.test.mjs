
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRange, restoreOffset, createReusePool } from '../src/list.mjs';

test('视口内范围', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 0, overscan: 0, total: 100 });
  assert.deepEqual(r, { start: 0, end: 4 });
});
test('滚动后范围跟随', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 500, overscan: 0, total: 100 });
  assert.deepEqual(r, { start: 10, end: 14 });
});
test('overscan 向外扩', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 500, overscan: 2, total: 100 });
  assert.deepEqual(r, { start: 8, end: 16 });
});
test('末尾不越界', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 4900, overscan: 2, total: 100 });
  assert.equal(r.end, 100);
});
test('itemHeight 非法返回空', () => {
  assert.deepEqual(visibleRange({ itemHeight: 0, viewportHeight: 200, scrollTop: 0, total: 10 }), { start: 0, end: 0 });
});

test('恢复偏移夹在范围内', () => {
  assert.equal(restoreOffset(500, { itemHeight: 50, total: 5 }), 249);
});
test('负数归零', () => {
  assert.equal(restoreOffset(-10, { itemHeight: 50, total: 5 }), 0);
});
test('空列表归零', () => {
  assert.equal(restoreOffset(100, { itemHeight: 50, total: 0 }), 0);
});

test('池内复用同一实例', () => {
  const p = createReusePool();
  let n = 0;
  const a = p.get('k', () => ({ id: ++n }));
  const b = p.get('k', () => ({ id: ++n }));
  assert.equal(a, b);
  assert.equal(n, 1);
});
test('超容量淘汰最久未用', () => {
  const p = createReusePool({ capacity: 2 });
  p.get('a', () => 'a'); p.get('b', () => 'b');
  p.get('c', () => 'c');
  assert.deepEqual(p.keys(), ['b', 'c']);
});
test('访问会刷新顺序', () => {
  const p = createReusePool({ capacity: 2 });
  p.get('a', () => 'a'); p.get('b', () => 'b');
  p.get('a', () => 'a');
  p.get('c', () => 'c');
  assert.deepEqual(p.keys(), ['a', 'c']);
});

// ---------------------------------------------------------------------------
// 位置保存 / 恢复
// ---------------------------------------------------------------------------
import {
  capturePosition,
  restorePosition,
  restoreCandidates,
  pickNeighborDirection,
  measureItems,
  defaultKeyOf,
  defaultHeightOf,
  normalizeDirection,
  EDGE_FRACTION,
} from '../src/list.mjs';

// 100 项、每项固定 50px、视口 300px 的基准列表
function fixedItems(n = 100, h = 50) {
  return Array.from({ length: n }, (_, i) => ({ id: `i${i}`, h }));
}
const H = { heightOf: (x) => x.h, itemHeight: 50, viewportHeight: 300 };

test('capture：锚点是滚动位置所在项，correction 为进入该项内部的像素', () => {
  // 100 项 * 50 = 5000，最大偏移 4700；4700 / 50 = 94 余 0
  const s = capturePosition(fixedItems(200), { ...H, scrollTop: 4700 });
  assert.equal(s.anchor.key, 'i94');
  assert.equal(s.anchor.correction, 0);
  assert.equal(s.offset, 4700);
});
test('capture：非整倍偏移带 correction', () => {
  const s = capturePosition(fixedItems(200), { ...H, scrollTop: 4730 });
  assert.equal(s.anchor.key, 'i94');
  assert.equal(s.anchor.correction, 30);
});
test('capture：锚点之前与之后的一屏邻居都记下', () => {
  const s = capturePosition(fixedItems(), { ...H, scrollTop: 1020 }); // i20, correction 20
  assert.equal(s.anchor.key, 'i20');
  assert.equal(s.prevKey, 'i19');
  assert.equal(s.nextKey, 'i21');
  assert.deepEqual(s.neighborKeysBefore, ['i19', 'i18', 'i17', 'i16', 'i15', 'i14']);
  assert.deepEqual(s.neighborKeysAfter, ['i21', 'i22', 'i23', 'i24', 'i25', 'i26']);
});
test('capture：滚动超出末尾时夹到最大偏移', () => {
  const s = capturePosition(fixedItems(10), { ...H, scrollTop: 99999 });
  assert.equal(s.offset, 200); // 500 - 300
  assert.equal(s.anchor.key, 'i4');
  assert.equal(s.anchor.correction, 0);
});
test('capture：空列表不设锚点', () => {
  const s = capturePosition([], { ...H, scrollTop: 10 });
  assert.equal(s.anchor, null);
  assert.equal(s.offset, 0);
});
test('capture：方向统一成 -1/0/1', () => {
  assert.equal(capturePosition(fixedItems(), { ...H, direction: 'down' }).direction, 1);
  assert.equal(capturePosition(fixedItems(), { ...H, direction: 'up' }).direction, -1);
  assert.equal(capturePosition(fixedItems(), { ...H, direction: 'sideways' }).direction, 0);
  assert.equal(normalizeDirection(-5), -1);
});

test('restore：数据没变，恢复到原偏移、零错位', () => {
  const items = fixedItems(200);
  const s = capturePosition(items, { ...H, scrollTop: 4730 });
  const r = restorePosition(s, items, H);
  assert.equal(r.scrollTop, 4730);
  assert.equal(r.error, 0);
  assert.equal(r.deleted, false);
});
test('restore：锚点上方插入两项，按 key 定位，内容不错位而旧偏移会错位', () => {
  const items = fixedItems();
  const s = capturePosition(items, { ...H, scrollTop: 4700 }); // 锚点 i94
  const fresh = [{ id: 'n0', h: 50 }, { id: 'n1', h: 50 }, ...items];
  const r = restorePosition(s, fresh, H);
  assert.equal(r.key, 'i94');
  assert.equal(r.error, 0);
  assert.equal(r.scrollTop, 4800);
  const byOffset = r.candidates.find((c) => c.strategy === 'offset');
  assert.equal(byOffset.error, 100); // 旧偏移 4700 落到了 i92 上，错了两项
  // 候选按错位距离排序，最优的是按 key 定位
  assert.equal(r.candidates[0].strategy, 'anchor+correction');
});
test('restore：项高度不固定且锚点上方插入高项，anchor+correction 仍零错位', () => {
  const items = fixedItems(20).map((x, i) => ({ ...x, h: i % 3 === 0 ? 80 : 40 }));
  const s = capturePosition(items, { ...H, scrollTop: 600 });
  const fresh = [{ id: 'big', h: 300 }, ...items];
  const r = restorePosition(s, fresh, H);
  assert.equal(r.error, 0);
  assert.equal(r.via, 'anchor+correction');
  assert.equal(r.key, s.anchor.key);
  assert.equal(r.scrollTop, s.anchor.top + 300 + s.anchor.correction);
});
test('restore：强制策略时用指定候选，错位如实返回', () => {
  const items = fixedItems(200);
  const s = capturePosition(items, { ...H, scrollTop: 4730 });
  assert.equal(s.anchor.correction, 30);
  const fresh = [{ id: 'n0', h: 50 }, ...items];
  const byOffset = restorePosition(s, fresh, { ...H, strategy: 'offset' });
  assert.equal(byOffset.via, 'offset');
  assert.equal(byOffset.scrollTop, 4730); // 被夹回最大偏移 4700？不，200 项最大 9700
  assert.equal(byOffset.error, 50);
  const strict = restorePosition(s, fresh, { ...H, strategy: 'anchor' });
  assert.equal(strict.via, 'anchor');
  assert.equal(strict.error, 30); // 丢掉 correction 的固定错位
});
test('restore：内容变短时夹住，不落到空白', () => {
  const items = fixedItems(200);
  const s = capturePosition(items, { ...H, scrollTop: 9000 });
  const short = fixedItems(10);
  const r = restorePosition(s, short, H);
  assert.equal(r.scrollTop, 200); // 10 * 50 - 300
  assert.ok(r.scrollTop >= 0);
});
test('restore：空列表回顶部', () => {
  const s = capturePosition(fixedItems(), { ...H, scrollTop: 5170 });
  assert.deepEqual(restorePosition(s, [], H), {
    scrollTop: 0, via: 'top', key: null, direction: null, deleted: false, error: 0, candidates: [],
  });
});

test('删除：锚点在顶部 20% 内，取后一项（下文）', () => {
  const items = fixedItems();
  const s = capturePosition(items, { ...H, scrollTop: 100 }); // i2 / 100 项
  const fresh = items.filter((x) => x.id !== 'i2');
  const r = restorePosition(s, fresh, H);
  assert.equal(r.deleted, true);
  assert.equal(r.via, 'neighbor-next');
  assert.equal(r.key, 'i3');
  assert.equal(r.direction, 'next');
});
test('删除：锚点在底部 20% 内，取前一项（上文）', () => {
  const items = fixedItems();
  const s = capturePosition(items, { ...H, scrollTop: 4900 }); // 夹到 i94
  assert.equal(s.anchor.key, 'i94');
  const fresh = items.filter((x) => x.id !== 'i94');
  const r = restorePosition(s, fresh, H);
  assert.equal(r.via, 'neighbor-prev');
  assert.equal(r.key, 'i93');
  assert.equal(r.direction, 'prev');
});
test('删除：中部按原滚动方向选邻居', () => {
  const items = fixedItems();
  const mid = capturePosition(items, { ...H, scrollTop: 2500 }); // i50
  const fresh = items.filter((x) => x.id !== 'i50');
  assert.equal(restorePosition(mid, fresh, H).key, 'i49'); // 静止按离中线定，50/99 > 0.5
  assert.equal(restorePosition({ ...mid, direction: 1 }, fresh, H).key, 'i51');
  assert.equal(restorePosition({ ...mid, direction: -1 }, fresh, H).key, 'i49');
});
test('删除：首选邻居也没了，沿保存的邻居窗口向外找', () => {
  const items = fixedItems();
  const s = capturePosition(items, { ...H, scrollTop: 2500, direction: 'down' }); // i50，向后
  assert.deepEqual(s.neighborKeysAfter.slice(0, 3), ['i51', 'i52', 'i53']);
  const fresh = items.filter((x) => !['i50', 'i51', 'i52'].includes(x.id));
  const r = restorePosition(s, fresh, H);
  assert.equal(r.key, 'i53');
  assert.equal(r.via, 'neighbor-next');
});
test('删除：反向邻居优先于直接邻居？不——首选方向的窗口整体优先', () => {
  const items = fixedItems();
  const s = capturePosition(items, { ...H, scrollTop: 4900, direction: 'down' }); // 夹到 i94，偏底部
  const fresh = items.filter((x) => !['i94', 'i93', 'i92'].includes(x.id));
  const r = restorePosition(s, fresh, H);
  assert.equal(r.key, 'i91'); // 前向窗口继续向外，位置规则压过滚动方向
  assert.equal(r.via, 'neighbor-prev');
  // 前向窗口整个都没了才轮到另一个方向
  const onlyAfter = items.filter((x) => x.id === 'i99');
  assert.equal(restorePosition(s, onlyAfter, H).key, 'i99');
});
test('删除：一屏内全被删，退回旧 index 夹取', () => {
  const items = fixedItems(100);
  const s = capturePosition(items, { ...H, scrollTop: 2500, direction: 'down' });
  const fresh = fixedItems(5).map((x) => ({ ...x, id: `z-${x.id}` }));
  const r = restorePosition(s, fresh, H);
  assert.equal(r.via, 'index');
  assert.equal(r.key, 'z-i4'); // index 50 夹到 5 项列表的末尾
  assert.equal(r.scrollTop, 0); // 5 * 50 < 视口 300，没有可滚空间
});
test('邻居方向：边界 20% 与滚动方向组合', () => {
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 10 }, direction: -1 }), 'next');
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 90 }, direction: 1 }), 'prev');
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 50 }, direction: 1 }), 'next');
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 50 }, direction: -1 }), 'prev');
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 49 } }), 'next');
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 51 } }), 'prev');
  // 边界可配置，归一到 [0, 0.5]
  assert.equal(pickNeighborDirection({ total: 100, anchor: { index: 50 } }, { edgeFraction: 0.6 }), 'prev');
  assert.equal(EDGE_FRACTION, 0.2);
});
test('邻居方向：单项列表恒取自身方向', () => {
  assert.equal(pickNeighborDirection({ total: 1, anchor: { index: 0 } }), 'next');
});

test('同串操作重放两次，最终位置逐字段相同', () => {
  const items = fixedItems(200);
  const fresh = [
    { id: 'a', h: 70 }, { id: 'b', h: 30 }, { id: 'c', h: 90 },
    ...items.filter((x) => x.id !== 'i103' && x.id !== 'i104').map((x, i) => ({ ...x, h: i % 4 ? 50 : 77 })),
  ];
  const run = () => {
    let s = capturePosition(items, { ...H, scrollTop: 5170, direction: 'down' });
    const first = restorePosition(s, fresh, H);
    // 二次进出：以第一次恢复结果再保存再恢复
    s = capturePosition(fresh, { ...H, scrollTop: first.scrollTop, direction: 'down' });
    const second = restorePosition(s, fresh, H);
    return { first, second };
  };
  assert.deepEqual(run(), run());
});

test('同串操作重放两次（锚点被删分支）结果相同', () => {
  const items = fixedItems(100);
  const fresh = items.filter((x) => !['i50', 'i51'].includes(x.id));
  const run = () => {
    const s = capturePosition(items, { ...H, scrollTop: 2500, direction: 'up' });
    return restorePosition(s, fresh, H);
  };
  assert.deepEqual(run(), run());
});

test('capture 不修改输入数据', () => {
  const items = fixedItems();
  const snap = JSON.stringify(items);
  capturePosition(items, { ...H, scrollTop: 333 });
  assert.equal(JSON.stringify(items), snap);
});
test('measureItems：累计 top、总高、key 索引；重复 key 取第一次', () => {
  const m = measureItems([{ id: 'a', h: 10 }, { id: 'b', h: 20 }, { id: 'a', h: 30 }], { heightOf: (x) => x.h });
  assert.deepEqual(m.tops, [0, 10, 30]);
  assert.equal(m.totalHeight, 60);
  assert.equal(m.index.get('a'), 0);
});
test('defaultKeyOf：对象取 key/id/_key，原始值自身', () => {
  assert.equal(defaultKeyOf({ key: 'k', id: 'i' }), 'k');
  assert.equal(defaultKeyOf({ id: 'i' }), 'i');
  assert.equal(defaultKeyOf({ _key: 'u' }), 'u');
  assert.equal(defaultKeyOf('raw'), 'raw');
  assert.equal(defaultKeyOf(null), null);
});
test('defaultHeightOf：显式高度优先，非法回退到 itemHeight', () => {
  assert.equal(defaultHeightOf({ h: 40 }, 50), 40);
  assert.equal(defaultHeightOf({ height: 60 }, 50), 60);
  assert.equal(defaultHeightOf({}, 50), 50);
  assert.equal(defaultHeightOf({ h: -1 }, 50), 50);
  assert.equal(defaultHeightOf({ h: 'x' }, 50), 50);
});
test('restoreCandidates：无锚点时返回空（交给删除分支）', () => {
  const s = capturePosition(fixedItems(), { ...H, scrollTop: 500 });
  assert.deepEqual(restoreCandidates(s, [], H), []);
  assert.deepEqual(restoreCandidates({ anchor: { key: 'missing' } }, fixedItems(), H), []);
});
