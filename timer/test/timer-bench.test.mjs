
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runComparison, TICK_INTERVAL_MS, STALE_LIMIT_MS } from '../bench/compare-state.mjs';

// 对照脚本在导入时不执行 main()，这里直接拿 runComparison() 的结构化结果做断言。
const r = runComparison();

test('两种做法对照整体判定通过', () => {
  assert.equal(r.ok, true);
});

test('回收阈值由跳动间隔二十倍定出', () => {
  assert.equal(TICK_INTERVAL_MS, 1000);
  assert.equal(STALE_LIMIT_MS, 20000);
  assert.equal(r.intervalMs, 1000);
  assert.equal(r.staleMultiplier, 20);
  assert.equal(r.staleThresholdMs, 20000);
});

test('按实例存：两个零时长探针同进程一起跑都对', () => {
  assert.equal(r.probePair.instance.pass, true);
  assert.equal(r.probePair.instance.zero.remaining, 0);
  assert.equal(r.probePair.instance.zero.done, true);
  assert.equal(r.probePair.instance.paused.remaining, 0);
  assert.equal(r.probePair.instance.paused.done, false);
  assert.equal(r.probePair.instance.paused.paused, true);
});

test('全局槽对照：探针同跑时暂停标记残留、立即完成被挡', () => {
  assert.equal(r.probePair.global.togetherPass, false);
  assert.equal(r.probePair.global.immediateCaseBlockedByStickyPause, true);
  assert.equal(r.probePair.global.reversedOrderLeak, true);
});

test('全局槽对照：第二个计时器覆盖第一个的剩余时间', () => {
  assert.equal(r.globalCrossTalk.crossTalk, true);
  assert.equal(r.globalCrossTalk.aExpectedAfter200, 800);
  assert.equal(r.globalCrossTalk.sharedAfterTickRemaining, 1800);
  assert.equal(r.globalCrossTalk.overwrittenBy, 'B');
});

test('十个计时器：隔离准确且活跃度清扫 8 留 2', () => {
  assert.equal(r.tenTimers.isolationOk, true);
  assert.equal(r.tenTimers.gcOk, true);
  assert.equal(r.tenTimers.sweepRemoved, 8);
  assert.deepEqual(r.tenTimers.survivorsAfterSweep, ['t0', 't1']);
  assert.equal(r.tenTimers.sizeAfterDestroy, 1);
});

test('规模对照：按实例存维护 2000 个键，sweep 后全部回收；全局始终 1 个槽', () => {
  assert.equal(r.scale.n, 2000);
  assert.equal(r.scale.globalStateKeys, 1);
  assert.equal(r.scale.instanceStateKeysAfterCreate, 2000);
  assert.equal(r.scale.reclaimedAll, true);
  assert.equal(r.scale.instanceKeysAfterSweep, 0);
});

test('重放两次轨迹一致，且服务端对账抹掉后台偏差', () => {
  assert.equal(r.replay.traceStable, true);
  assert.equal(r.replay.reconcileWipesDrift, true);
  assert.equal(r.replay.withReconcile.remaining, 0);
  assert.equal(r.replay.withReconcile.done, true);
  assert.notEqual(r.replay.localOnly.remaining, 0);
  assert.equal(r.replay.localOnly.done, false);
});

test('选型：单实例全局假设成立，十实例选按实例', () => {
  assert.equal(r.chosenForSingleInstance, 'global');
  assert.equal(r.chosenForTenInstances, 'perInstance');
  assert.equal(r.strategies.global.stateKeys, 1);
  assert.equal(r.strategies.perInstance.isolation, 1);
});

test('耗时对照两边都跑完且有记录', () => {
  assert.equal(r.timing.ticks, 10000);
  assert.ok(r.timing.globalMs >= 0);
  assert.ok(r.timing.perInstanceMs >= 0);
  assert.ok(typeof r.timing.note === 'string');
});
