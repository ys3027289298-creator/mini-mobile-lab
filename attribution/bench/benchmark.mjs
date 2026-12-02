// 归因验收基准：用固定种子的确定性世界，把「三个结论」和两种方法的
// 覆盖率/准确率全部算出来，并跑硬性自检（重放一致、顺序无关、多种子 20% 稳健、
// 选型稳定、最后点击规则有真实多候选案例）。CLI 见 run-attribution-bench.mjs。
//
// 运行：node attribution/bench/run-attribution-bench.mjs
// 产物：artifacts/attribution-results.json（确定性，重复运行字节一致）。

import { generateWorld, CHANNELS, DEFAULT_SIM_PARAMS } from '../src/simulate.mjs';
import { percentile, nearestRankPercentile, maxRelativeDeviation, msToMinutes } from '../src/stats.mjs';
import {
  attributeEvents,
  attributeLegacyUniqueKey,
  attributeNaiveLastNoGate,
  createAttributionStore,
} from '../src/engine.mjs';
import {
  attributeBySystemSource,
  evaluateAttribution,
  compareMethods,
  weightSensitivity,
} from '../src/methods.mjs';
import { fingerprintCollisionStats } from '../src/fingerprint.mjs';
import { replayCheck, stableStringify, resultFingerprint } from '../src/replay.mjs';
import { mulberry32, shuffled } from '../src/rng.mjs';

export const BENCH_SEEDS = [20261203, 7, 4242];
export const MAIN_SEED = 20261203;
export const TOLERANCE = 0.2; // 三个结论的多种子漂移上限：两成

const WEIGHT_PAIRS = [
  [0.5, 0.5],
  [0.7, 0.3],
  [0.3, 0.7],
  [0.6, 0.4],
  [0.4, 0.6],
];

// 手工构造的题面反例：同一安装命中三条同指纹待匹配记录——
// 一条来自 2 小时前（超 P90 门限，丢弃），两条来自不同渠道且都在门限内，
// 必须按最后一次点击归到 ch-search，而不是两条都算或取最早。
export function canonicalRepeatClickCase() {
  const t0 = Date.UTC(2026, 10, 20, 12, 0, 0);
  const fp = {
    model: 'iPhone14,5', os: 'ios', osVersion: '17.5',
    screenWidth: 1170, screenHeight: 2532, ip: '112.97.42.101',
  };
  const thresholdMs = 30 * 60_000; // 演示用 30 分钟门限
  const events = {
    clicks: [
      { id: 'clk-demo-old', ts: t0 - 2 * 3600_000, channel: 'ch-feed', fp },
      { id: 'clk-demo-a', ts: t0 - 10 * 60_000, channel: 'ch-feed', fp },
      { id: 'clk-demo-b', ts: t0 - 4 * 60_000, channel: 'ch-search', fp },
    ],
    installs: [
      { id: 'ins-demo', ts: t0, population: 'campaign', trueChannel: 'ch-search', fp },
    ],
  };
  const result = attributeEvents(events, { thresholdMs });
  const a = result.assignments[0];
  return {
    events,
    thresholdMinutes: 30,
    assignment: a,
    expectedChannel: 'ch-search',
    expectedClickId: 'clk-demo-b',
    passed: a.matched && a.channel === 'ch-search' && a.clickId === 'clk-demo-b' && a.candidateCount === 2,
  };
}

// 单个种子的完整测算。
function evaluateSeed(seed) {
  const world = generateWorld({ seed });
  const trueGaps = world.truthLinks.map((t) => t.gapMs);
  const thresholdMs = percentile(trueGaps, 0.9);
  const thresholdNearest = percentileNearest(trueGaps, 0.9);

  // 生产中阈值只能从「可观测的正常耗时」估计：用系统来源参数确认的链路子集
  // （等价于历史上 referrer 完整时积累的点击-安装样本），检验估计口径偏差。
  const sysInstallIds = new Set(world.installs.filter((i) => i.systemSource).map((i) => i.id));
  const sysGapSamples = world.truthLinks.filter((t) => sysInstallIds.has(t.installId)).map((t) => t.gapMs);
  const thresholdFromSysMs = percentile(sysGapSamples, 0.9);

  const opts24 = { thresholdMs, ipPrefix: 24 };
  const opts16 = { thresholdMs, ipPrefix: 16 };

  const fp24 = attributeEvents(world, opts24);
  const fp16 = attributeEvents(world, opts16);
  const legacyUnique = attributeLegacyUniqueKey(world, { ipPrefix: 24 });
  const naiveNoGate = attributeNaiveLastNoGate(world, { ipPrefix: 24 });
  const sysAttr = attributeBySystemSource(world);

  const metrics = {
    fingerprint24Campaign: evaluateAttribution(fp24.assignments, world.installs, { population: 'campaign' }),
    fingerprint24All: evaluateAttribution(fp24.assignments, world.installs, { population: 'all' }),
    fingerprint16Campaign: evaluateAttribution(fp16.assignments, world.installs, { population: 'campaign' }),
    systemCampaign: evaluateAttribution(sysAttr.assignments, world.installs, { population: 'campaign' }),
    legacyUniqueCampaign: evaluateAttribution(legacyUnique.assignments, world.installs, { population: 'campaign' }),
    naiveNoGateCampaign: evaluateAttribution(naiveNoGate.assignments, world.installs, { population: 'campaign' }),
  };

  const comparison = compareMethods([
    { method: 'system_source', metrics: metrics.systemCampaign },
    { method: 'fingerprint', metrics: metrics.fingerprint24Campaign },
  ]);
  const sensitivity = weightSensitivity([
    { method: 'system_source', metrics: metrics.systemCampaign },
    { method: 'fingerprint', metrics: metrics.fingerprint24Campaign },
  ], WEIGHT_PAIRS);

  // 生成世界里真实的「多候选且跨渠道、最后点击胜出」案例（R3 的端到端证据）。
  const lastClickCases = fp24.assignments
    .filter((a) => a.matched && a.candidateCount >= 2)
    .map((a) => {
      const truth = world.truthLinks.find((t) => t.installId === a.installId);
      return {
        installId: a.installId,
        winnerClickId: a.clickId,
        assignedChannel: a.channel,
        candidateCount: a.candidateCount,
        runnerUpChannel: a.runnerUp?.channel ?? null,
        truthLastChannel: truth?.channel ?? null,
        winnerIsTruthLast: truth ? a.clickId === truth.clickId : null,
      };
    });

  const collisionClicks = fingerprintCollisionStats(world.clicks);
  const collisionInstalls = fingerprintCollisionStats(world.installs);

  return {
    seed,
    world,
    threshold: {
      quantile: 0.9,
      method: 'type7-linear-interpolation',
      sampleCount: trueGaps.length,
      thresholdMs: Math.round(thresholdMs * 1000) / 1000,
      thresholdMinutes: Math.round(msToMinutes(thresholdMs) * 100) / 100,
      nearestRankThresholdMinutes: Math.round(msToMinutes(thresholdNearest) * 100) / 100,
      medianMinutes: Math.round(msToMinutes(percentile(trueGaps, 0.5)) * 100) / 100,
      meanMinutes: Math.round((trueGaps.reduce((a, b) => a + b, 0) / trueGaps.length / 60000) * 100) / 100,
      maxMinutes: Math.round(msToMinutes(Math.max(...trueGaps)) * 100) / 100,
      estimatedFromSystemSourceMs: Math.round(thresholdFromSysMs * 1000) / 1000,
      estimatedFromSystemSourceMinutes: Math.round(msToMinutes(thresholdFromSysMs) * 100) / 100,
      estimatorRelativeError: Math.round(Math.abs(thresholdFromSysMs - thresholdMs) / thresholdMs * 1000) / 1000,
    },
    metrics,
    comparison,
    sensitivity,
    lastClickCases,
    collision: { clicks: collisionClicks, installs: collisionInstalls },
    fingerprints: {
      sha256: resultFingerprint(fp24.assignments),
    },
  };
}

// 最近秩分位（口径对照）。
function percentileNearest(xs, p) {
  return nearestRankPercentile(xs, p);
}

// 顺序无关性：把事件随机打乱后重算，按 installId 对齐的归因必须与规范顺序一致。
function orderIndependenceCheck(main) {
  const rng = mulberry32(MAIN_SEED ^ 0x5151);
  const shuffledEvents = {
    clicks: shuffled(rng, main.world.clicks),
    installs: shuffled(rng, main.world.installs),
  };
  const reshuffled = attributeEvents(shuffledEvents, {
    thresholdMs: main.threshold.thresholdMs,
    ipPrefix: 24,
  });
  const canonical = new Map(main.world && attributeEvents(
    { clicks: main.world.clicks, installs: main.world.installs },
    { thresholdMs: main.threshold.thresholdMs, ipPrefix: 24 },
  ).assignments.map((a) => [a.installId, a]));
  const same = reshuffled.assignments.every((a) => stableStringify(a) === stableStringify(canonical.get(a.installId)));
  return { passed: same, shuffledCount: shuffledEvents.clicks.length + shuffledEvents.installs.length };
}

// 事件存储幂等：同一批事件投递两次，重复被去重，归因哈希不变。
function storeIdempotencyCheck(main) {
  const store = createAttributionStore({ thresholdMs: main.threshold.thresholdMs, ipPrefix: 24 });
  const batch = { clicks: main.world.clicks, installs: main.world.installs };
  const first = store.ingestBatch(batch);
  const second = store.ingestBatch(batch);
  const inStore = store.attributeAll();
  const pure = attributeEvents(batch, { thresholdMs: main.threshold.thresholdMs, ipPrefix: 24 });
  return {
    passed:
      second.duplicatedClicks === batch.clicks.length &&
      second.duplicatedInstalls === batch.installs.length &&
      first.duplicatedClicks === 0 &&
      first.duplicatedInstalls === 0 &&
      stableStringify(inStore.assignments) === stableStringify(pure.assignments),
    counts: store.counts(),
    redeliveredDuplicates: { clicks: second.duplicatedClicks, installs: second.duplicatedInstalls },
  };
}

export function runBenchmark(options = {}) {
  const seeds = options.seeds ?? BENCH_SEEDS;
  const seedResults = seeds.map(evaluateSeed);
  const main = seedResults.find((r) => r.seed === MAIN_SEED) ?? seedResults[0];

  // 世界确定性：同参数同种子再生成一次必须完全相同。
  const worldAgain = generateWorld({ seed: main.seed });
  const worldDeterministic = stableStringify({ clicks: main.world.clicks, installs: main.world.installs })
    === stableStringify({ clicks: worldAgain.clicks, installs: worldAgain.installs });

  // 重放两次：同一事件跑两遍归因，结果哈希一致。
  const replay = replayCheck(
    { clicks: main.world.clicks, installs: main.world.installs },
    (ev) => attributeEvents(ev, { thresholdMs: main.threshold.thresholdMs, ipPrefix: 24 }),
    { runs: 2 },
  );

  const orderCheck = orderIndependenceCheck(main);
  const storeCheck = storeIdempotencyCheck(main);
  const demoCase = canonicalRepeatClickCase();

  // 多种子稳健性（两成误差）：以中位数为中心算最大相对漂移。
  const thresholdVals = seedResults.map((r) => r.threshold.thresholdMinutes);
  const coverageVals = seedResults.map((r) => r.metrics.fingerprint24Campaign.coverage);
  const accuracyVals = seedResults.map((r) => r.metrics.fingerprint24Campaign.accuracy);
  const robust = {
    seeds,
    thresholdMinutesBySeed: thresholdVals.map((v, i) => ({ seed: seeds[i], value: v })),
    fingerprintCoverageBySeed: coverageVals.map((v, i) => ({ seed: seeds[i], value: Math.round(v * 1000) / 1000 })),
    fingerprintAccuracyBySeed: accuracyVals.map((v, i) => ({ seed: seeds[i], value: Math.round(v * 1000) / 1000 })),
    maxRelativeDeviation: {
      thresholdMinutes: +maxRelativeDeviation(thresholdVals, percentile(thresholdVals, 0.5)).toFixed(4),
      fingerprintCoverage: +maxRelativeDeviation(coverageVals, percentile(coverageVals, 0.5)).toFixed(4),
      fingerprintAccuracy: +maxRelativeDeviation(accuracyVals, percentile(accuracyVals, 0.5)).toFixed(4),
      systemThresholdEstimator: +Math.max(...seedResults.map((r) => r.threshold.estimatorRelativeError)).toFixed(4),
    },
    tolerance: TOLERANCE,
  };
  robust.within20pct =
    robust.maxRelativeDeviation.thresholdMinutes <= TOLERANCE &&
    robust.maxRelativeDeviation.fingerprintCoverage <= TOLERANCE &&
    robust.maxRelativeDeviation.fingerprintAccuracy <= TOLERANCE &&
    robust.maxRelativeDeviation.systemThresholdEstimator <= TOLERANCE;

  const mainFp = main.metrics.fingerprint24Campaign;
  const mainSys = main.metrics.systemCampaign;
  const allFp = main.metrics.fingerprint24All;

  const lastClickMultiCases = main.lastClickCases.filter((c) => c.winnerIsTruthLast === true);
  const allSeedsSelectFp = seedResults.every((r) => r.comparison.winner === 'fingerprint');
  const sensitivityAllFp = main.sensitivity.every((s) => s.winner === 'fingerprint');

  const gates = {
    worldDeterministic,
    replayTwiceIdentical: replay.identical,
    replaySha256Stable: replay.fingerprints[0] === replay.fingerprints[1],
    inputOrderIndependent: orderCheck.passed,
    storeRedeliveryIdempotent: storeCheck.passed,
    canonicalRepeatClickCasePassed: demoCase.passed,
    thresholdIsP90: Math.abs(main.threshold.thresholdMs - percentile(main.world.truthLinks.map((t) => t.gapMs), 0.9)) < 1e-6,
    robustnessWithin20pct: robust.within20pct,
    fpPrecisionAboveFloor: mainFp.accuracy >= main.comparison.precisionFloor,
    fpCoverageWellAboveSystem: mainFp.coverage - mainSys.coverage >= 0.25,
    rankingSelectsFingerprintMain: main.comparison.winner === 'fingerprint',
    rankingSelectsFingerprintAllSeeds: allSeedsSelectFp,
    rankingRobustToWeights: sensitivityAllFp,
    realLastClickCasesExist: lastClickMultiCases.length >= 10,
    everyInstallExactlyOneAssignment: mainFp.total === main.world.installs.filter((i) => i.population !== 'organic').length
      && new Set(main.world.installs.map((i) => i.id)).size === main.world.installs.length,
    scenarioScaleEcho: mainSys.attributed >= 250 && mainSys.attributed <= 400,
    residualUnmatchedReported: mainFp.attributed < mainFp.total,
  };
  const allPass = Object.values(gates).every(Boolean);

  const result = {
    schema: 'attribution-results/v1',
    meta: {
      task: 'deferred-deep-link-attribution',
      node: process.version,
      seeds: BENCH_SEEDS,
      mainSeed: MAIN_SEED,
      quantileMethod: 'Type-7 linear interpolation',
      randomness: 'mulberry32 seeded; no Math.random/Date.now in result core',
      params: DEFAULT_SIM_PARAMS,
      channels: CHANNELS,
    },
    scenario: {
      adPlatformNewUsers: 800,
      backendRecordedApprox: 300,
      window: main.world.window,
      note: '800 = 投放后台口径的投放安装；系统来源参数口径覆盖 321/800（主种子），与「我们后台只记了三百」同量级。',
    },
    conclusions: {
      fingerprintComposition: {
        name: 'four-tuple-device-fingerprint',
        productionProfile: 'standard-exact',
        fields: [
          { key: 'model', label: '机型', encoding: '精确型号代码小写去空白，如 iPhone14,5 / 2304FPN6DG；不用系列名档位' },
          { key: 'osVersion', label: '系统版本', encoding: '系统族 + 主.次版本，如 android/14.0、ios/17.5；丢弃补丁号' },
          { key: 'screen', label: '屏幕尺寸', encoding: '物理分辨率 宽x高(px) 整数，如 1170x2532；不用英寸档位' },
          { key: 'ipSegment', label: 'IP 段', encoding: 'IPv4 /24 前三段，如 112.97.42.0/24；不用 /16 粗段' },
        ],
        matchPredicate: 'fingerprintKey 完全相等 且 -5s <= installTs-clickTs <= thresholdMs',
        keyExample: 'fp|iphone14,5|ios/17.5|1170x2532|112.97.42',
        collision: {
          clicks: {
            distinctKeys: main.collision.clicks.distinctKeys,
            totalRecords: main.collision.clicks.totalRecords,
            maxKeySize: main.collision.clicks.maxKeySize,
            meanKeySize: +main.collision.clicks.meanKeySize.toFixed(2),
            sharedKeyRecordFraction: +main.collision.clicks.sharedKeyRecordFraction.toFixed(4),
          },
          installs: {
            distinctKeys: main.collision.installs.distinctKeys,
            maxKeySize: main.collision.installs.maxKeySize,
            sharedKeyRecordFraction: +main.collision.installs.sharedKeyRecordFraction.toFixed(4),
          },
        },
        granularitySensitivity: {
          ipPrefix24: { coverage: +main.metrics.fingerprint24Campaign.coverage.toFixed(4), accuracy: +main.metrics.fingerprint24Campaign.accuracy.toFixed(4) },
          ipPrefix16: { coverage: +main.metrics.fingerprint16Campaign.coverage.toFixed(4), accuracy: +main.metrics.fingerprint16Campaign.accuracy.toFixed(4) },
          decision: '生产用 /24：精度优先（误伤比漏匹配更糟），/16 仅在生产实测 IP 漂移导致覆盖率明显下滑时作为回退。',
        },
      },
      timeThreshold: {
        rule: 'thresholdMs = P90(正常点击→安装间隔分布)；gap > thresholdMs 的候选直接不匹配',
        ...main.threshold,
      },
      repeatClickRule: {
        rule: 'last_click_wins',
        specification: [
          '对每个安装，取指纹键相等且通过时间门限的全部待匹配点击作为候选；',
          '候选按 (clickTs 降序, clickId 升序) 排序，第一条即归因渠道 = 最后一次点击的渠道；',
          '同一安装只产出一个归因结果；多条候选不重复计归因（禁止「都算一次」导致渠道量翻倍）；',
          '无候选时记 unmatched，不猜测渠道（漏匹配优于误伤）。',
        ],
        tieBreak: ['clickTs desc', 'clickId asc'],
        canonicalDemoCase: demoCase.assignment,
        canonicalDemoPassed: demoCase.passed,
        realWorldMultiCandidateCases: lastClickMultiCases.length,
        sampleCases: main.lastClickCases.slice(0, 8),
      },
    },
    methods: {
      system_source: {
        description: '系统/商店安装来源参数（Install Referrer / 商店来源）',
        campaign: compactMetrics(mainSys),
        allInstalls: compactMetrics(evaluateAttribution(
          attributeBySystemSource(main.world).assignments,
          main.world.installs, { population: 'all' },
        )),
      },
      fingerprint: {
        description: '延迟深链 + 四元组指纹 + P90 时间门限 + 最后点击（本方案，/24）',
        campaign: compactMetrics(mainFp),
        allInstalls: compactMetrics(allFp),
      },
      baselines: {
        naiveLastNoGate: compactMetrics(main.metrics.naiveNoGateCampaign),
        legacyUniqueKey: compactMetrics(main.metrics.legacyUniqueCampaign),
      },
    },
    ranking: main.comparison,
    weightSensitivity: main.sensitivity,
    robustness: robust,
    replay: {
      ...replay,
      orderIndependence: orderCheck,
      storeIdempotency: storeCheck,
      worldDeterministic,
      assignmentsSha256: replay.canonicalSha256,
    },
    datasetCounts: main.world.counts,
    gates,
    allPass,
  };

  return result;
}

function compactMetrics(m) {
  return {
    total: m.total,
    attributed: m.attributed,
    correct: m.correct,
    wrong: m.wrong,
    coverage: +m.coverage.toFixed(4),
    matchRate: +m.matchRate.toFixed(4),
    accuracy: +m.accuracy.toFixed(4),
    correctRate: +m.correctRate.toFixed(4),
    wrongRateAmongAttributed: +m.wrongRateAmongAttributed.toFixed(4),
  };
}

function robustDev(result, key) {
  return result.robustness.maxRelativeDeviation[key];
}
