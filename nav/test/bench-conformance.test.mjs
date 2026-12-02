import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBench, replayScenario, SEED, TOLERANCE } from '../bench/nav-bench.mjs';

// bench 的三个结论纳入 node --test，数值断言带 20% 容差带。
let cached = null;
function bench() { return (cached ??= runBench()); }

test('结论一：补全层数 = 目标页深度，误差 <= 20%', () => {
  const c = bench().concludes.completionLayersRule;
  assert.equal(c.withinTolerance, true);
  assert.ok(c.relativeError <= TOLERANCE);
  // 对照：按页面名路径段数猜深度会超出容差（本题明确不从名字猜）
  assert.ok(bench().layers.naive.relativeError > TOLERANCE);
});

test('结论二：构造页 100% 标记，且 100% 挡住正常跳转', () => {
  const c = bench().concludes.backOnlyMark;
  assert.equal(c.withinTolerance, true);
  assert.equal(c.markingRate, 1);
  assert.equal(c.rejectionRate, 1);
  assert.equal(c.emptyParamRate, 0);
});

test('结论三：快照 24h 截止，扫描逐点一致，缺时间戳不恢复', () => {
  const b = bench();
  const c = b.concludes.snapshotRestore;
  assert.equal(c.withinTolerance, true);
  assert.equal(c.agreement, 1);
  assert.ok(c.cutoffRelativeError <= TOLERANCE);
  assert.equal(b.snapshot.rejectsSnapshotWithoutTimestamp, true);
});

test('两种跳转按耗时与守卫覆盖率排序选一个', () => {
  const j = bench().jump;
  assert.equal(j.chosenForCompletion, 'direct');
  assert.deepEqual(j.rankedForCompletion, ['direct', 'replay']);
  assert.equal(j.chosenForUserJump, 'replay');
  assert.deepEqual(j.rankedForUserJump, ['replay', 'direct']);
  assert.ok(j.direct.guardCoverage < j.replay.guardCoverage);
  assert.ok(j.direct.medianMs <= j.replay.medianMs);
});

test('同一条推送重放两次栈结构逐字段相同', () => {
  const r = replayScenario();
  assert.equal(r.equal, true);
  // 再跑一遍 bench 里独立生成的两个世界
  const b = bench();
  assert.equal(b.replay.equal, true);
  assert.equal(b.seed, SEED);
});

test('持久化路径：存盘后冷启动恢复真实路径再压目标页', () => {
  const p = bench().persistence;
  assert.equal(p.mode, 'restore');
  assert.deepEqual(p.routes, ['/', '/home/topics', '/home/topics/topic', '/detail']);
});
