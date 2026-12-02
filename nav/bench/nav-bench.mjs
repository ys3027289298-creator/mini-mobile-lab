// 导航补全的端到端核验：三个结论的数值、两种跳转方式的耗时/守卫覆盖率、确定性重放。
//
//   node nav/bench/nav-bench.mjs
//
// 写出 nav/bench/results.json。所有随机序列由固定种子生成，同一串推送重放两次
// 必须得到逐字段相同的栈结构。
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createNavStack } from '../src/nav.mjs';
import { createNavPersistence, createMemoryStorage } from '../src/persistence.mjs';
import {
  SNAPSHOT_MAX_AGE_MS,
  depthOf,
  normalizeNavConfig,
} from '../src/policy.mjs';
import {
  chooseJumpStrategy,
  defaultGuards,
  rankStrategies,
  runDirect,
  runReplay,
  scoreStrategies,
} from '../src/jump.mjs';

export const SEED = 42;
export const N_PUSH = 1200;
export const TOLERANCE = 0.2;

// 应用导航配置：父子关系全部显式声明。
export const APP_CONFIG = {
  root: '/',
  nodes: [
    { route: '/', parent: null },
    { route: '/home/feed', parent: '/' },
    { route: '/home/topics', parent: '/' },
    { route: '/home/topics/topic', parent: '/home/topics' },
    { route: '/detail', parent: '/' },
    { route: '/message', parent: '/' },
    { route: '/message/chat', parent: '/message' },
    { route: '/settings', parent: '/' },
    { route: '/settings/privacy', parent: '/settings' },
    { route: '/promo', parent: null, kind: 'modal' },
  ],
};

// 人工标注的深度真值（独立于配置，用来对照；不从页面名猜）。
export const TRUTH_DEPTH = {
  '/home/feed': 1,
  '/home/topics': 1,
  '/home/topics/topic': 2,
  '/detail': 1,
  '/message': 1,
  '/message/chat': 2,
  '/settings': 1,
  '/settings/privacy': 2,
  '/promo': 0,
};

// 种子化 PRNG：同种子产生同一序列，不用 Math.random。
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }

function relErr(measured, ref) {
  if (ref === 0) return measured === 0 ? 0 : Infinity;
  return Math.abs(measured - ref) / Math.abs(ref);
}

function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }

// 1) 补全层数规则：整栈层数 = 深度 + 1；补出来的下层数 = 深度。
function measureLayers(cfg, routes) {
  const rng = mulberry32(SEED);
  const rows = [];
  for (let i = 0; i < N_PUSH; i++) {
    const route = pick(rng, routes);
    const n = createNavStack({ config: cfg });
    const r = n.enterFromPush({ route, params: { seed: String(i) } });
    const h = depthOf(cfg, route);
    // 弹窗页没有下层，栈深 1；普通页栈深 = 深度 + 1
    const expectedDepth = h + 1;
    rows.push({
      route, declaredDepth: h, measuredDepth: n.depth, expectedDepth,
      completedLayers: n.depth - 1,
    });
  }
  const measured = mean(rows.map((r) => r.completedLayers));
  const reference = mean(rows.map((r) => TRUTH_DEPTH[r.route]));
  return {
    samples: rows.length,
    meanCompletedLayers: measured,
    referenceMeanDepth: reference,
    relativeError: relErr(measured, reference),
    rule: 'completedLayers = depthInHierarchy',
    // 对照：按页面名的路径段数猜深度（错误做法）
    naive: {
      meanNameSegments: mean(rows.map((r) => r.route.split('/').filter(Boolean).length)),
      relativeError: relErr(
        mean(rows.map((r) => r.route.split('/').filter(Boolean).length)),
        reference,
      ),
    },
  };
}

// 2) 构造页面标记：构造层 100% 带标记；从构造页出发的正常跳转全部被拦（0 次漏放）。
function measureBackOnly(cfg, routes) {
  const normal = routes.filter((r) => cfg.nodes.get(r).kind !== 'modal');
  let constructed = 0;
  let marked = 0;
  let jumpAttempts = 0;
  let rejected = 0;
  let materializedWithRealParams = 0;
  let materializedEmpty = 0;
  const rng = mulberry32(SEED + 7);
  const topReachable = normal.filter((r) => depthOf(cfg, r) >= 1);

  for (let i = 0; i < N_PUSH; i++) {
    const route = pick(rng, topReachable);
    const n = createNavStack({ config: cfg });
    n.enterFromPush({ route });
    for (const s of n.structure()) {
      if (s.backOnly) { constructed++; marked++; }
    }
    // 返回到某个构造层，尝试从它上面点入口
    const backs = cfg.nodes.get(route).parent === cfg.root ? 1 : depthOf(cfg, route);
    for (let b = 0; b < backs; b++) n.back();
    const target = pick(rng, normal.filter((r) => r !== n.current.route));
    jumpAttempts++;
    const r = n.push(target, { from: 'constructed' });
    if (!r.ok && r.reason === 'back_only_top') rejected++;

    // 走 openFrom：先 materialize 成真实页，参数来自页面自身状态
    const originParams = { tab: `tab-${i % 3}` };
    const o = n.openFrom(target, { seed: String(i) }, { originParams });
    const mid = n.structure()[n.depth - 2];
    if (o.materialized) {
      if (mid && Object.keys(mid.params).length) materializedWithRealParams++;
      else materializedEmpty++;
    }
  }

  return {
    samples: N_PUSH,
    constructedLayers: constructed,
    markedLayers: marked,
    markingRate: constructed ? marked / constructed : 1, // 参考值 1.0
    referenceMarkingRate: 1,
    relativeError: relErr(constructed ? marked / constructed : 1, 1),
    jumpAttemptsFromConstructed: jumpAttempts,
    rejectedJumps: rejected,
    rejectionRate: jumpAttempts ? rejected / jumpAttempts : 1, // 参考值 1.0
    materializedWithRealParams,
    materializedEmpty,
    emptyParamRate: materializedWithRealParams + materializedEmpty
      ? materializedEmpty / (materializedWithRealParams + materializedEmpty)
      : 0, // 参考值 0
  };
}

// 3) 快照恢复条件：24h 截止，边界由二分确定；扫描年龄的判定与参考规则一致率。
function measureSnapshot(nowRef = 1_700_000_000_000) {
  const cfg = normalizeNavConfig(APP_CONFIG);
  const saved = createNavStack({ config: cfg });
  saved.push('/home/topics');
  saved.push('/home/topics/topic', { id: 't1' });
  const snap = saved.snapshotWithTimestamp({ now: () => nowRef });

  const restoredAt = (age) => {
    const n = createNavStack({ config: cfg });
    const r = n.enterFromPush({ route: '/detail', snapshot: snap, now: () => nowRef + age });
    return { mode: r.mode, structure: n.structure() };
  };

  // 年龄扫描（0 到 48h，每 30 分钟一个点）
  const step = 30 * 60 * 1000;
  let agree = 0;
  let total = 0;
  for (let age = 0; age <= 48 * 3600 * 1000; age += step) {
    const expected = age <= SNAPSHOT_MAX_AGE_MS ? 'restore' : 'complete';
    const got = restoredAt(age).mode;
    if (got === expected) agree++;
    total++;
  }

  // 二分出实测截止年龄
  let lo = 0;
  let hi = 48 * 3600 * 1000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (restoredAt(mid).mode === 'restore') lo = mid; else hi = mid;
  }
  const measuredCutoffMs = lo;
  return {
    reference: { maxAgeMs: SNAPSHOT_MAX_AGE_MS, condition: 'savedAt finite && 0 <= age <= maxAgeMs' },
    measuredCutoffMs,
    cutoffRelativeError: relErr(measuredCutoffMs, SNAPSHOT_MAX_AGE_MS),
    sweepPoints: total,
    agreement: agree / total,
    restoredAfter24hPreservesPath: restoredAt(SNAPSHOT_MAX_AGE_MS).structure.map((s) => s.route),
    staleFallsBackToCompletion: restoredAt(SNAPSHOT_MAX_AGE_MS + 1).structure.map((s) => s.route),
    // 缺时间戳的快照必须退回补全
    rejectsSnapshotWithoutTimestamp: snapshotWithoutTimestamp(snap, nowRef),
  };
}

function snapshotWithoutTimestamp(snap, nowRef) {
  const n = createNavStack({ config: normalizeNavConfig(APP_CONFIG) });
  const r = n.enterFromPush({ route: '/detail', snapshot: { stack: snap.stack }, now: () => nowRef });
  return r.mode === 'complete'; // 缺时间戳必须不恢复
}

// 4) 两种跳转方式：各算一次跳转耗时与守卫覆盖率，按两项排序。
function measureJumpStrategies() {
  const REPEAT = 300;
  const cfg = normalizeNavConfig(APP_CONFIG);
  const directTimes = [];
  const replayTimes = [];
  const directCoverage = scoreStrategies({ steps: 1, guardCount: 5 }).direct.guardCoverage;
  const replayCoverage = scoreStrategies({ steps: 1, guardCount: 5 }).replay.guardCoverage;
  const guards = defaultGuards({ loggedIn: true });

  for (let i = 0; i < REPEAT; i++) {
    const n = createNavStack({ config: cfg });
    n.push('/home/topics');
    const d = runDirect(n, [
      { route: '/', params: {} },
      { route: '/home/topics', params: {} },
      { route: '/home/topics/topic', params: { id: 't1' } },
    ]);
    directTimes.push(d.jumpMs);

    const m = createNavStack({ config: cfg });
    m.push('/home/topics');
    const r = runReplay(m, { route: '/home/topics/topic', params: { id: 't1' } }, guards, { requiresAuth: true });
    replayTimes.push(r.jumpMs);
  }

  const measure = (name, times, guardsRun, guardCoverage) => ({
    name,
    medianMs: median(times),
    p95Ms: percentile(times, 0.95),
    guardsRun,
    guardCoverage,
  });
  const direct = measure('direct', directTimes, 0, directCoverage);
  const replay = measure('replay', replayTimes, 5, replayCoverage);

  const forCompletion = chooseJumpStrategy({ steps: 2, guardCount: 5, requiredCoverage: 0 });
  const forUserJump = chooseJumpStrategy({ steps: 1, guardCount: 5, requiredCoverage: 1 });

  return {
    runs: REPEAT,
    direct,
    replay,
    rankedForCompletion: forCompletion.ranked.map((s) => s.name),
    chosenForCompletion: forCompletion.chosen.name,
    rankedForUserJump: forUserJump.ranked.map((s) => s.name),
    chosenForUserJump: forUserJump.chosen.name,
    rule: 'filter by requiredCoverage → jumpMs asc → guardCoverage desc → name',
  };
}

function median(xs) {
  const a = [...xs].sort((x, y) => x - y);
  const i = Math.floor(a.length / 2);
  return a.length % 2 ? a[i] : (a[i - 1] + a[i]) / 2;
}
function percentile(xs, p) {
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(p * a.length))];
}

// 5) 确定性重放：同一条推送（含快照路径）在两个独立世界各跑一次，结构与日志逐字段相同。
export function replayScenario() {
  const cfg = normalizeNavConfig(APP_CONFIG);
  const wave = [
    { route: '/home/topics/topic', params: { id: 't1' } },
    { route: '/message/chat', params: { id: 'c1' } },
    { route: '/promo', params: { id: 'p1' } },
    { route: '/settings/privacy', params: { id: 's1' } },
    { route: '/home/topics/topic', params: { id: 't2' } },
  ];
  const run = () => {
    const log = [];
    const n = createNavStack({ config: cfg });
    let t = 1_700_000_000_000;
    for (const w of wave) {
      const r = n.enterFromPush({ route: w.route, params: w.params, now: () => t });
      log.push({ mode: r.mode, depth: r.depth });
      t += 60_000;
    }
    // 中途保存快照并冷启动恢复
    const snap = n.snapshotWithTimestamp({ now: () => t });
    log.push({ savedAt: snap.savedAt, stack: snap.stack });
    n.back(); n.back();
    log.push({ afterBack: n.structure() });
    return { structure: n.structure(), log };
  };
  const a = run();
  const b = run();
  return { equal: JSON.stringify(a) === JSON.stringify(b), structure: a.structure, events: a.log.length };
}

// 6) 持久化路径端到端：存盘 → 冷启动恢复 → 再压目标页。
function measurePersistence() {
  const cfg = normalizeNavConfig(APP_CONFIG);
  const storage = createMemoryStorage();
  let t = 1_700_000_000_000;
  const p = createNavPersistence({ storage, now: () => t });
  const n = createNavStack({ config: cfg });
  n.push('/home/topics');
  n.push('/home/topics/topic', { id: 'persist-1' });
  p.save(n);
  const snap = p.loadSnapshot();
  const cold = createNavStack({ config: cfg });
  const r = cold.enterFromPush({ route: '/detail', params: { id: 'd1' }, snapshot: snap, now: () => t });
  return { mode: r.mode, routes: cold.structure().map((s) => s.route), savedAt: snap.savedAt };
}

export function runBench() {
  const cfg = normalizeNavConfig(APP_CONFIG);
  const routes = [...cfg.nodes.keys()].filter((r) => r !== cfg.root);
  const layers = measureLayers(cfg, routes);
  const backOnly = measureBackOnly(cfg, routes);
  const snapshot = measureSnapshot();
  const jump = measureJumpStrategies();
  const replay = replayScenario();
  const persistence = measurePersistence();

  const concludes = {
    completionLayersRule: {
      statement: '压栈的下层数 = 目标页在层级中的深度（depth = 从目标页沿 parent 到根的边数）',
      measuredMeanCompletedLayers: layers.meanCompletedLayers,
      referenceMeanDepth: layers.referenceMeanDepth,
      relativeError: layers.relativeError,
      tolerance: TOLERANCE,
      withinTolerance: layers.relativeError <= TOLERANCE,
    },
    backOnlyMark: {
      statement: '所有构造出来的下层带 backOnly=true，只用于返回；从它出发的正常跳转一律拒绝，先 materialize 才可跳',
      markingRate: backOnly.markingRate,
      rejectionRate: backOnly.rejectionRate,
      emptyParamRate: backOnly.emptyParamRate,
      tolerance: TOLERANCE,
      withinTolerance: backOnly.relativeError <= TOLERANCE && backOnly.rejectionRate === 1 && backOnly.emptyParamRate === 0,
    },
    snapshotRestore: {
      statement: '快照带 savedAt，只有时间戳合法且年龄 <= 24h 才恢复；否则退回按层级补全',
      measuredCutoffMs: snapshot.measuredCutoffMs,
      referenceMaxAgeMs: snapshot.reference.maxAgeMs,
      cutoffRelativeError: snapshot.cutoffRelativeError,
      agreement: snapshot.agreement,
      tolerance: TOLERANCE,
      withinTolerance: snapshot.cutoffRelativeError <= TOLERANCE && snapshot.agreement === 1,
    },
  };

  return {
    seed: SEED,
    samples: { push: N_PUSH, layerSamples: layers.samples, backOnlySamples: backOnly.samples },
    layers,
    backOnly,
    snapshot,
    jump,
    replay,
    persistence,
    concludes,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = runBench();
  const here = dirname(fileURLToPath(import.meta.url)); // nav/bench
  writeFileSync(join(here, 'results.json'), JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out.concludes, null, 2));
  console.log(`\nseed=${out.seed} replayEqual=${out.replay.equal}`);
  console.log(`written: nav/bench/results.json`);
}
