
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PHASES,
  splitStartup,
  startupClosure,
  planRegistration,
  packFirstScreen,
  coldReadMs,
  packingGain,
  compareColdFixes,
  planSplash,
  rankStrategies,
  createRng,
  simulateColdStart,
  replay,
  withinTolerance,
} from '../src/startup.mjs';

test('三段加总等于首屏时间', () => {
  const r = splitStartup({ framework: 1800, data: 900, frame: 300 });
  assert.equal(r.total, 3000);
  assert.equal(r.values.framework + r.values.data + r.values.frame, r.total);
});
test('各段占比之和为 1', () => {
  const r = splitStartup({ framework: 60, data: 30, frame: 10 });
  const s = PHASES.reduce((a, k) => a + r.shares[k], 0);
  assert.equal(Math.round(s * 1e6) / 1e6, 1);
});
test('占比符合六成框架初始化', () => {
  const r = splitStartup({ framework: 1800, data: 900, frame: 300 });
  assert.ok(Math.abs(r.shares.framework - 0.6) < 1e-9);
});
test('主导段是框架初始化', () => {
  assert.equal(splitStartup({ framework: 1800, data: 900, frame: 300 }).dominant, 'framework');
});
test('负数与缺省按 0', () => {
  const r = splitStartup({ framework: -5, data: undefined });
  assert.equal(r.total, 0);
  assert.equal(r.dominant, null);
});

test('闭包含传递依赖且依赖在前', () => {
  const closure = startupClosure({
    entry: 'home',
    requires: { home: ['list', 'net'], list: ['store'], net: ['store'], store: [] },
  });
  assert.deepEqual(closure.slice().sort(), ['home', 'list', 'net', 'store']);
  assert.ok(closure.indexOf('store') < closure.indexOf('list'));
  assert.ok(closure.indexOf('list') < closure.indexOf('home'));
});
test('无入口闭包为空', () => {
  assert.deepEqual(startupClosure({}), []);
});
test('环依赖不死循环', () => {
  const c = startupClosure({ entry: 'a', requires: { a: ['b'], b: ['a'] } });
  assert.deepEqual(c.slice().sort(), ['a', 'b']);
});

test('首屏闭包内先注册、闭包外延后', () => {
  const p = planRegistration({
    entry: 'home',
    requires: { home: ['list'], list: [] },
    modules: ['home', 'list', 'camera', 'maps', 'push'],
    initMs: { home: 100, list: 50, camera: 80, maps: 70, push: 40 },
  });
  assert.deepEqual(p.eager, ['list', 'home']);
  assert.deepEqual(p.deferred.slice().sort(), ['camera', 'maps', 'push']);
});
test('延后注册省下的份额', () => {
  const p = planRegistration({
    entry: 'home',
    requires: { home: ['list'], list: [] },
    modules: ['home', 'list', 'camera', 'maps', 'push'],
    initMs: { home: 100, list: 50, camera: 80, maps: 70, push: 40 },
  });
  assert.equal(p.eagerMs, 150);
  assert.equal(p.deferredMs, 190);
  assert.ok(Math.abs(p.savedRatio - 190 / 340) < 1e-9);
});
test('边界由依赖集合定、不按目录前缀', () => {
  // tracker 与 maps 同属定位空间，但首屏不依赖它，就该延后
  const p = planRegistration({
    entry: 'home',
    requires: { home: ['list'], list: [] },
    modules: ['home', 'list', 'maps', 'tracker'],
  });
  assert.ok(p.deferred.includes('tracker'));
  assert.equal(p.eager.includes('tracker'), false);
});
test('闭包里引用了未提供的模块要报出', () => {
  const p = planRegistration({ entry: 'home', requires: { home: ['ghost'], ghost: [] }, modules: ['home'] });
  assert.deepEqual(p.missing, ['ghost']);
});

test('打包只含首屏必需资源', () => {
  const r = packFirstScreen({
    resources: [
      { name: 'css', bytes: 30000 },
      { name: 'hero', bytes: 120000 },
      { name: 'camera-lut', bytes: 9000000 },
    ],
    required: ['css', 'hero'],
  });
  assert.deepEqual(r.bundle, ['css', 'hero']);
  assert.deepEqual(r.excluded, ['camera-lut']);
  assert.equal(r.bytes, 150000);
  assert.equal(r.reads, 2);
});
test('必需资源缺失要报出', () => {
  const r = packFirstScreen({ resources: [{ name: 'css', bytes: 1 }], required: ['font'] });
  assert.deepEqual(r.missing, ['font']);
});
test('打包不改变字节量', () => {
  const resources = [{ name: 'a', bytes: 10 }, { name: 'b', bytes: 20 }];
  const all = packFirstScreen({ resources, required: ['a', 'b'] });
  assert.equal(all.bytes, 30);
});

test('零次读盘耗时为 0', () => {
  assert.equal(coldReadMs({ reads: 0, bytes: 1000 }), 0);
});
test('读盘耗时按寻道加字节', () => {
  assert.equal(coldReadMs({ reads: 3, bytes: 1000 }), 3 * 4 + 1000 * 0.00002);
});
test('打包省下的是寻道不是字节', () => {
  const packed = { bundle: ['a', 'b', 'c', 'd'], bytes: 4000, reads: 4 };
  const g = packingGain(packed);
  const before = coldReadMs({ reads: 4, bytes: 4000 });
  const after = coldReadMs({ reads: 1, bytes: 4000 });
  assert.equal(g.beforeMs, before);
  assert.equal(g.afterMs, after);
  assert.ok(Math.abs(g.savedMs - 3 * 4) < 1e-9);
  assert.ok(Math.abs(after - before) < before); // 字节没变，省的是寻道
});
test('打包减少随机读比单纯裁代码更有效（文件多字节少时）', () => {
  const c = compareColdFixes({ files: 40, bytes: 200000, slimRatio: 0.3 });
  assert.equal(c.better, 'bundle');
});
test('极大文件时裁代码更有效', () => {
  const c = compareColdFixes({ files: 3, bytes: 100000000, slimRatio: 0.3 });
  assert.equal(c.better, 'slim');
});

test('启动屏下限低于首帧时时长由首帧定', () => {
  const s = planSplash({ firstFrameMs: 3000, minShowMs: 1000 });
  assert.equal(s.visibleMs, 3000);
  assert.equal(s.beyondFloorMs, 2000);
  assert.equal(s.limitedBy, 'firstFrame');
});
test('下限高于首帧时暴露为被下限限制', () => {
  const s = planSplash({ firstFrameMs: 400, minShowMs: 1000 });
  assert.equal(s.visibleMs, 1000);
  assert.equal(s.limitedBy, 'minShow');
});
test('相等时两者同时决定', () => {
  assert.equal(planSplash({ firstFrameMs: 1000, minShowMs: 1000 }).limitedBy, 'both');
});

test('两条路线按启动耗时与后台干扰排序', () => {
  const r = rankStrategies([
    { name: 'defer-to-background', launchMs: 800, interferenceMs: 400 },
    { name: 'trim-work', launchMs: 1200, interferenceMs: 0 },
  ]);
  assert.equal(r.chosen.name, 'defer-to-background');
  assert.equal(r.ranked[1].name, 'trim-work');
  assert.deepEqual(r.ranked.map((x) => x.rank), [1, 2]);
});
test('启动耗时相同则选干扰小的', () => {
  const r = rankStrategies([
    { name: 'a', launchMs: 900, interferenceMs: 300 },
    { name: 'b', launchMs: 900, interferenceMs: 50 },
  ]);
  assert.equal(r.chosen.name, 'b');
});
test('空策略集无选择', () => {
  assert.equal(rankStrategies([]).chosen, null);
});

test('同一 seed 序列一致', () => {
  const a = createRng(42), b = createRng(42);
  for (let i = 0; i < 20; i++) assert.equal(a(), b());
});
test('序列落在 [0,1)', () => {
  const r = createRng(7);
  for (let i = 0; i < 100; i++) {
    const v = r();
    assert.ok(v >= 0 && v < 1);
  }
});

test('同一份冷启动重放两次分布完全一致', () => {
  const spec = {
    timings: {
      framework: { baseMs: 1800, jitterMs: 300 },
      data: { baseMs: 900, jitterMs: 400 },
      frame: { baseMs: 300, jitterMs: 100 },
    },
    entry: 'home',
    requires: { home: ['list'], list: [] },
    modules: ['home', 'list', 'camera'],
    initMs: { home: 100, list: 50, camera: 80 },
    resources: [{ name: 'css', bytes: 30000 }, { name: 'camera', bytes: 9000000 }],
    required: ['css'],
    splash: { minShowMs: 1000 },
    strategies: [{ name: 'trim', launchMs: 1200, interferenceMs: 0 }],
  };
  const a = replay(spec, 5, { seed: 123 });
  const b = replay(spec, 5, { seed: 123 });
  assert.deepEqual(a.totals, b.totals);
  assert.deepEqual(a.runs, b.runs);
});
test('重放的冷却时间落在基准与抖动区间', () => {
  const r = replay(
    { timings: { framework: { baseMs: 1000, jitterMs: 200 }, data: 0, frame: 0 } },
    10,
    { seed: 9 },
  );
  for (const t of r.totals) assert.ok(t >= 1000 && t <= 1200 + 1e-9);
});
test('不同 seed 产出不同但可复现', () => {
  const spec = { timings: { framework: { baseMs: 1000, jitterMs: 500 } } };
  const x = replay(spec, 1, { seed: 1 }).totals[0];
  const y = replay(spec, 1, { seed: 2 }).totals[0];
  const z = replay(spec, 1, { seed: 2 }).totals[0];
  assert.equal(y, z);
  assert.notEqual(x, y);
});
test('一次冷启动串起三段与各条结论', () => {
  const r = simulateColdStart(
    {
      timings: { framework: 1800, data: 900, frame: 300 },
      entry: 'home',
      requires: { home: ['list'], list: [] },
      modules: ['home', 'list', 'camera'],
      initMs: { home: 100, list: 50, camera: 80 },
      resources: [{ name: 'css', bytes: 30000 }, { name: 'camera', bytes: 9000000 }],
      required: ['css'],
      splash: { minShowMs: 1000 },
    },
    { seed: 1 },
  );
  assert.equal(r.totalMs, 3000);
  assert.equal(r.split.dominant, 'framework');
  assert.deepEqual(r.registration.eager, ['list', 'home']);
  assert.deepEqual(r.resources.bundle, ['css']);
  assert.equal(r.splash.limitedBy, 'firstFrame');
});

test('误差两成以内通过', () => {
  assert.equal(withinTolerance(1100, 1000).within, true);
  assert.equal(withinTolerance(900, 1000).within, true);
});
test('超出两成不通过', () => {
  const r = withinTolerance(1300, 1000);
  assert.equal(r.within, false);
  assert.ok(Math.abs(r.relError - 0.3) < 1e-9);
});
test('实测为 0 时仅估算为 0 算通过', () => {
  assert.equal(withinTolerance(0, 0).within, true);
  assert.equal(withinTolerance(5, 0).within, false);
});
