// 滚动位置恢复策略仿真：存偏移 vs 存主键 vs 主键+偏移修正。
//
// 用法：node list/bench/restore-sim.mjs [cases] [seed]
// 产物：artifacts/restore-sim.json
//
// 每个 case：随机生成一份列表，随机滚动后 capturePosition 保存；
// 再生成一份「刷新后」的列表（上方插入、下方追加、局部删除、高度变化、
// 倒序插入新消息），用三种策略恢复，量「恢复后视口顶端对应的内容
// 与保存时视口顶端内容的偏差」——以像素计，即错位距离。
//
// 所有测量都直接调用 ../src/list.mjs 的出厂函数，报告随代码演进。

import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  capturePosition,
  restorePosition,
  measureItems,
} from '../src/list.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = path.join(__dirname, '..', '..', 'artifacts');

// 确定性随机：同一 seed 重放两次逐位相同
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ri = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

const VIEWPORT = 640;

function makeList(rng, n, { variableHeight, reverse }) {
  const items = [];
  for (let i = 0; i < n; i++) {
    items.push({
      id: `k${i}`,
      h: variableHeight ? pick(rng, [48, 56, 64, 72, 96, 120]) : 56,
      // 倒序列表：id 越大越靠前（新消息在最上面）
      pos: i,
    });
  }
  return reverse ? items.reverse() : items;
}

// 刷新：对每个 case 至少制造一种会改变位置的内容变化
function refresh(rng, items, { reverse }) {
  let out = [...items];
  const kind = pick(rng, ['insert-top', 'insert-top', 'delete', 'grow', 'append', 'delete-burst']);
  if (kind === 'insert-top') {
    const k = ri(rng, 1, 8);
    const fresh = Array.from({ length: k }, (_, i) => ({
      id: `new-${i}-${Math.floor(rng() * 1e9)}`,
      h: pick(rng, [56, 72, 96]),
      pos: -i,
    }));
    out = [...fresh, ...out];
  } else if (kind === 'append') {
    const k = ri(rng, 1, 8);
    out = [...out, ...Array.from({ length: k }, (_, i) => ({
      id: `tail-${i}-${Math.floor(rng() * 1e9)}`, h: 56, pos: out.length + i,
    }))];
  } else if (kind === 'delete') {
    const k = ri(rng, 1, 5);
    const drop = new Set();
    for (let i = 0; i < k; i++) drop.add(pick(rng, out).id);
    out = out.filter((x) => !drop.has(x.id));
  } else if (kind === 'delete-burst') {
    const at = ri(rng, 0, Math.max(0, out.length - 1));
    const k = ri(rng, 3, 20);
    out = out.filter((_, i) => i < at || i >= at + k);
  } else if (kind === 'grow') {
    // 高度变化：图片加载完、展开长文；锚点上方变化会让裸偏移错位
    out = out.map((x, i) => (i % 4 === 0 ? { ...x, h: x.h + pick(rng, [20, 40, 80]) } : x));
  }
  return { items: out, kind, reverse };
}

const keyOf = (x) => x.id;
const heightOf = (x) => x.h;
const opts = { keyOf, heightOf, viewportHeight: VIEWPORT };

// 期望内容：保存时视口顶端所在项 + 进入该项内部的像素
function expectedContent(items, scrollTop) {
  const m = measureItems(items, { keyOf, heightOf });
  let i = 0;
  for (; i < m.tops.length; i++) {
    const bottom = m.tops[i] + m.heights[i];
    if (scrollTop < bottom) break;
  }
  if (i >= items.length) return { key: null, into: 0 };
  return { key: keyOf(items[i]), into: scrollTop - m.tops[i] };
}

// 错位距离：按「哪个 key 在视口顶端、进入内部多少像素」比较，再折算成像素。
// 同 key 时 = |into1 - into2|；key 不同时，用两项在刷新后列表中的相对
// 距离（跨了几个项）近似成像素，避免不同 key 无法直接比较。
function misalignment(itemsBefore, expected, itemsAfter, scrollTop, mAfter) {
  const got = expectedContent(itemsAfter, scrollTop);
  if (expected.key != null && got.key === expected.key) return { px: Math.abs(got.into - expected.into), sameKey: true };
  if (expected.key == null) return { px: 0, sameKey: true };
  const a = mAfter.index.get(expected.key);
  const b = got.key == null ? mAfter.items.length : mAfter.index.get(got.key);
  if (a === undefined) return { px: Infinity, sameKey: false };
  // 跨项数 × 平均项高
  const avg = mAfter.totalHeight / Math.max(1, mAfter.items.length);
  return { px: Math.abs(a - b) * avg + Math.abs(got.into - expected.into), sameKey: false };
}

function runCase(rng, { reverse }) {
  const variableHeight = rng() < 0.6;
  const n = ri(rng, 20, 400);
  const before = makeList(rng, n, { variableHeight, reverse });
  const mBefore = measureItems(before, { keyOf, heightOf });
  const maxScroll = Math.max(0, mBefore.totalHeight - VIEWPORT);
  const saved = capturePosition(before, {
    keyOf, heightOf: reverse ? heightOf : heightOf, viewportHeight: VIEWPORT,
    scrollTop: Math.floor(rng() * (maxScroll + 1)),
    direction: pick(rng, [1, -1, 0]),
  });
  if (!saved.anchor) return null;
  const expected = { key: saved.anchor.key, into: saved.anchor.correction };

  const { items: after, kind } = refresh(rng, before, { reverse });
  const mAfter = measureItems(after, { keyOf, heightOf });
  const maxAfter = Math.max(0, mAfter.totalHeight - VIEWPORT);

  const results = {};
  for (const strategy of ['offset', 'anchor', 'anchor+correction', 'auto']) {
    const r = restorePosition(saved, after, { ...opts, strategy });
    // offset 策略要的是「裸偏移」：旧实现就是 restoreOffset(min(saved, max))
    const scrollTop = strategy === 'offset'
      ? Math.min(Math.max(0, saved.offset), maxAfter)
      : r.scrollTop;
    const mis = misalignment(before, expected, after, scrollTop, mAfter);
    results[strategy] = {
      scrollTop,
      px: Number.isFinite(mis.px) ? Math.round(mis.px) : null,
      lost: !Number.isFinite(mis.px),
      sameKey: mis.sameKey,
      via: strategy === 'offset' ? 'offset' : r.via,
    };
  }
  return { kind, reverse, variableHeight, n, total: before.length, after: after.length, results, saved };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

function summarize(rows) {
  const summary = {};
  for (const strategy of ['offset', 'anchor', 'anchor+correction', 'auto']) {
    const px = rows.map((r) => r.results[strategy].px).filter((x) => x != null).sort((a, b) => a - b);
    const lost = rows.filter((r) => r.results[strategy].lost).length;
    const exact = rows.filter((r) => r.results[strategy].px === 0).length;
    const withinOne = rows.filter((r) => r.results[strategy].px != null && r.results[strategy].px <= 56).length;
    summary[strategy] = {
      meanPx: Math.round(px.reduce((a, b) => a + b, 0) / Math.max(1, px.length)),
      p50Px: percentile(px, 0.5),
      p90Px: percentile(px, 0.9),
      exactRate: exact / rows.length,
      withinOneItemRate: withinOne / rows.length,
      lostRate: lost / rows.length,
    };
  }
  return summary;
}

function byKind(rows) {
  const kinds = [...new Set(rows.map((r) => r.kind))].sort();
  return Object.fromEntries(kinds.map((kind) => {
    const sub = rows.filter((r) => r.kind === kind);
    return [kind, { cases: sub.length, ...summarize(sub) }];
  }));
}

async function main() {
  const cases = Number(process.argv[2] ?? 5000);
  const seed = Number(process.argv[3] ?? 20261202);
  const rng = mulberry32(seed);
  const rows = [];
  for (let i = 0; i < cases; i++) {
    const row = runCase(rng, { reverse: i % 4 === 0 });
    if (row) rows.push(row);
  }
  // 重放一致性：同一 seed 再跑一遍，逐行比较
  const rng2 = mulberry32(seed);
  const replay = [];
  for (let i = 0; i < cases; i++) {
    const row = runCase(rng2, { reverse: i % 4 === 0 });
    if (row) replay.push(row);
  }
  const deterministic = JSON.stringify(rows) === JSON.stringify(replay);

  const report = {
    meta: { cases: rows.length, requested: cases, seed, viewport: VIEWPORT, deterministic },
    overall: summarize(rows),
    byKind: byKind(rows),
    reverse: { cases: rows.filter((r) => r.reverse).length, ...summarize(rows.filter((r) => r.reverse)) },
    reverseInsertTop: {
      cases: rows.filter((r) => r.reverse && r.kind === 'insert-top').length,
      ...summarize(rows.filter((r) => r.reverse && r.kind === 'insert-top')),
    },
    forwardInsertTop: {
      cases: rows.filter((r) => !r.reverse && r.kind === 'insert-top').length,
      ...summarize(rows.filter((r) => !r.reverse && r.kind === 'insert-top')),
    },
    forward: { cases: rows.filter((r) => !r.reverse).length, ...summarize(rows.filter((r) => !r.reverse)) },
    variableHeight: { cases: rows.filter((r) => r.variableHeight).length, ...summarize(rows.filter((r) => r.variableHeight)) },
    fixedHeight: { cases: rows.filter((r) => !r.variableHeight).length, ...summarize(rows.filter((r) => !r.variableHeight)) },
  };
  await mkdir(ARTIFACTS, { recursive: true });
  await writeFile(path.join(ARTIFACTS, 'restore-sim.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
