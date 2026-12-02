import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBenchmark, BENCH_SEEDS, MAIN_SEED, canonicalRepeatClickCase } from '../bench/benchmark.mjs';

// 基准是确定性的：这里直接跑完整三种子验收，并把「三个结论」的主种子数值锁死。
// 若生成器/规则被改动导致数值漂移，测试会红 —— 此时应先确认变化合理，
// 再同步更新 REPORT.md 与 artifacts/attribution-results.json（跑 verify.sh）。
const result = runBenchmark();

test('基准全部硬自检通过', () => {
  const failed = Object.entries(result.gates).filter(([, v]) => !v).map(([k]) => k);
  assert.deepEqual(failed, []);
  assert.equal(result.allPass, true);
});

test('结论二：时间阈值 = 正常耗时 P90，主种子锁定 25.97 分钟（约 26 分钟）', () => {
  const t = result.conclusions.timeThreshold;
  assert.equal(t.quantile, 0.9);
  assert.equal(t.sampleCount, 800);
  assert.equal(t.thresholdMinutes, 25.97);
  // 口径对照：最近秩 P90 与线性插值接近；系统来源子集估计偏差 ≤ 两成
  assert.ok(Math.abs(t.nearestRankThresholdMinutes - t.thresholdMinutes) < 2);
  assert.ok(t.estimatorRelativeError <= 0.2);
  // 多种子阈值都落在 20~35 分钟区间（结论对种子不敏感，误差远小于两成）
  for (const s of result.robustness.thresholdMinutesBySeed) {
    assert.ok(s.value >= 20 && s.value <= 35, `seed ${s.seed} threshold ${s.value}`);
  }
  assert.ok(result.robustness.maxRelativeDeviation.thresholdMinutes <= 0.2);
});

test('结论一：指纹组成是精确四元组且 /24 口径，碰撞被量化', () => {
  const f = result.conclusions.fingerprintComposition;
  assert.deepEqual(f.fields.map((x) => x.key), ['model', 'osVersion', 'screen', 'ipSegment']);
  assert.equal(f.productionProfile, 'standard-exact');
  assert.match(f.keyExample, /^fp\|/);
  // 共享簇严重：点击记录绝大多数落在共享键上（问题真实存在）
  assert.ok(f.collision.clicks.sharedKeyRecordFraction > 0.9);
  assert.ok(f.collision.clicks.maxKeySize >= 30);
  // /24 与 /16 两种粒度都达到高精度（时间门限是主要防线）
  assert.ok(f.granularitySensitivity.ipPrefix24.accuracy >= 0.95);
  assert.ok(f.granularitySensitivity.ipPrefix16.accuracy >= 0.95);
});

test('结论三：重复点击按最后一次点击归因，手工反例与真实案例都成立', () => {
  const rule = result.conclusions.repeatClickRule;
  assert.equal(rule.rule, 'last_click_wins');
  assert.deepEqual(rule.tieBreak, ['clickTs desc', 'clickId asc']);
  assert.equal(rule.canonicalDemoPassed, true);
  assert.equal(rule.canonicalDemoCase.channel, 'ch-search');
  assert.equal(rule.canonicalDemoCase.clickId, 'clk-demo-b');
  assert.ok(rule.realWorldMultiCandidateCases >= 10);
  const demo = canonicalRepeatClickCase();
  assert.equal(demo.passed, true);
});

test('两种方法各算覆盖率与准确率：系统准但覆盖窄，指纹覆盖广且精度达标', () => {
  const sys = result.methods.system_source.campaign;
  const fp = result.methods.fingerprint.campaign;
  assert.equal(sys.total, 800);
  assert.equal(sys.accuracy, 1); // 平台参数即真值
  assert.ok(sys.coverage >= 0.35 && sys.coverage <= 0.48); // 321/800 ≈ 后台三百
  assert.ok(fp.coverage >= 0.75 && fp.coverage <= 0.90);
  assert.ok(fp.accuracy >= 0.95);
  assert.ok(fp.coverage - sys.coverage >= 0.25);
  // 题面公式口径 matchRate 与 coverage 同值
  assert.equal(fp.matchRate, fp.coverage);
  // 自然量压力口径下精度仍 ≥ 0.95
  assert.ok(result.methods.fingerprint.allInstalls.accuracy >= 0.95);
});

test('按两项指标排序选型为 fingerprint，且三种子/权重敏感性都不变', () => {
  assert.equal(result.ranking.winner, 'fingerprint');
  assert.equal(result.ranking.ranked[0].method, 'fingerprint');
  assert.ok(result.robustness.within20pct);
  assert.equal(result.robustness.seeds.length, 3);
  assert.deepEqual(BENCH_SEEDS, [MAIN_SEED, 7, 4242]);
  assert.ok(result.weightSensitivity.every((w) => w.winner === 'fingerprint'));
  assert.ok(result.gates.rankingSelectsFingerprintAllSeeds);
});

test('重放保证：两次归因 identical 且有 64 位哈希；顺序无关；存储重投幂等', () => {
  assert.equal(result.replay.identical, true);
  assert.equal(result.replay.fingerprints[0], result.replay.fingerprints[1]);
  assert.match(result.replay.canonicalSha256, /^[0-9a-f]{64}$/);
  assert.equal(result.replay.orderIndependence.passed, true);
  assert.equal(result.replay.storeIdempotency.passed, true);
  assert.equal(result.replay.worldDeterministic, true);
});

test('三种子的三个数值结论漂移都在两成以内', () => {
  const d = result.robustness.maxRelativeDeviation;
  assert.ok(d.thresholdMinutes <= 0.2);
  assert.ok(d.fingerprintCoverage <= 0.2);
  assert.ok(d.fingerprintAccuracy <= 0.2);
  assert.ok(d.systemThresholdEstimator <= 0.2);
});
