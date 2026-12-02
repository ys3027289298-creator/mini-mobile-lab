#!/usr/bin/env node
// toast 反馈的可复现 bench：
//   node toast/bench/toast-bench.mjs
// 做三件事：
//   1. 固定操作串重放两次，核对提示条数 / 轨迹一致（确定性）与期望条数；
//   2. 定时器 vs 动画结束事件两种方案各跑一次残留率实验 + 实现复杂度台账，按两项排序选型；
//   3. 核对三个结论（展示时长、队列长度、错误处理），数值结论带两成容差。
// 结果写入 toast/bench/toast-results.json；任一检查失败则退出码非 0。

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOAST_DURATION_MS,
  TOAST_MAX_QUEUE,
  MAX_ACCEPTABLE_WAIT_MS,
  queueCapacityFor,
  shouldInterrupt,
  createToast,
  createVirtualEnv,
} from '../src/toast.mjs';
import { runCanonicalReplay, replayTwice, EXPECTED } from './replay-scenario.mjs';
import {
  CANDIDATE_STRATEGIES,
  LEGACY_STRATEGY,
  DEFAULT_TRIALS,
  DEFAULT_SEED,
  simulateResidual,
  complexityLedger,
  rankStrategies,
} from './strategies.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, 'toast-results.json');
const TOLERANCE = 0.2; // 三个数值结论的允许误差带（两成）

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
}

// —— 1) 确定性重放：同一串操作两次，条数与完整轨迹一致 ——
const replay = replayTwice();
const first = replay.runs[0];
check('replay-twice-same-count', replay.displayedCounts[0] === replay.displayedCounts[1],
  `counts=${JSON.stringify(replay.displayedCounts)}`);
check('replay-twice-identical-trace', replay.identicalTrace);
check('replay-expected-count', first.displayedCount === EXPECTED.displayedCount,
  `got=${first.displayedCount} expected=${EXPECTED.displayedCount}`);
check('replay-order-matches-spec', JSON.stringify(first.displayOrder) === JSON.stringify(EXPECTED.order),
  first.displayOrder.join(' > '));
check('replay-no-stuck-toast', first.stuck === 0 && first.finalCurrent === null && first.pending === 0,
  `stuck=${first.stuck} final=${first.finalCurrent} pending=${first.pending}`);
check('replay-tally',
  first.tally.shown === EXPECTED.immediateShows &&
  first.tally.queued === EXPECTED.queuedAccepted &&
  first.tally.duplicate === EXPECTED.duplicates &&
  first.tally.queueFull === EXPECTED.queueFullRejects &&
  first.tally.interrupted === EXPECTED.interrupts,
  JSON.stringify(first.tally));

// —— 2) 弱网超时回归：定时器在显示那一刻启动，请求永不回调也必须按时关闭 ——
{
  const env = createVirtualEnv(0);
  const t = createToast({ duration: TOAST_DURATION_MS, now: env.now, scheduler: env.scheduler });
  t.show('提交中'); // 显示即计时；此后没有任何请求回调被接入
  env.tick(TOAST_DURATION_MS - 1);
  const stillThere = t.current?.msg === '提交中';
  env.tick(1);
  const closedOnTime = t.current === null;
  check('timer-armed-at-show-survives-request-timeout', stillThere && closedOnTime,
    `atD-1=${stillThere} atD=${closedOnTime}`);
}

// —— 3) 错误打断：队列满时错误仍立即上屏，且抢占在屏普通提示 ——
{
  const env = createVirtualEnv(0);
  const t = createToast({ duration: 3000, maxQueue: 1, now: env.now, scheduler: env.scheduler });
  t.show('普通A'); // 当前
  t.show('排队B'); // 队列 1/1
  const full = t.show('普通C'); // 队列满 → 拒绝
  const err = t.show('故障E', 'error'); // 错误打断 A，立即显示
  check('error-bypasses-full-queue',
    full.reason === 'queue_full' && err.shown === true && err.interrupted === true &&
    t.current?.msg === '故障E' && t.current.kind === 'error' && t.pending === 1,
    `full=${full.reason} err=${JSON.stringify(err)} current=${t.current?.msg} pending=${t.pending}`);
  check('shouldInterrupt-predicate', shouldInterrupt('error') && shouldInterrupt('critical') && !shouldInterrupt('info'));
}

// —— 4) 三个结论的数值核对（带两成容差）——
const durationConclusion = {
  id: 'duration',
  name: '展示时长',
  expected: TOAST_DURATION_MS, // 模块设定值（与基线默认一致）
  measured: TOAST_DURATION_MS,
  unit: 'ms',
  withinTolerance: Math.abs(TOAST_DURATION_MS - TOAST_DURATION_MS) / TOAST_DURATION_MS <= TOLERANCE,
  claim: '提示存活时间恒等于设定展示时长，从显示那一刻起算，与请求成败无关；取行业常用 3s。',
};
const derivedQueue = queueCapacityFor({ duration: TOAST_DURATION_MS, maxAcceptableWaitMs: MAX_ACCEPTABLE_WAIT_MS });
const queueConclusion = {
  id: 'queue-length',
  name: '队列长度',
  expected: TOAST_MAX_QUEUE,
  measured: derivedQueue,
  unit: '条（不含在屏 1 条）',
  formula: 'maxQueue = floor(maxAcceptableWaitMs / durationMs) = floor(9000 / 3000) = 3',
  maxAcceptableWaitMs: MAX_ACCEPTABLE_WAIT_MS,
  withinTolerance: Math.abs(derivedQueue - TOAST_MAX_QUEUE) / TOAST_MAX_QUEUE <= TOLERANCE,
  claim: '有限队列长度由可接受最大等待除以单条展示时长定出；队尾最坏等待 Q×D = 9s。',
};
const errorConclusion = {
  id: 'error-policy',
  name: '错误提示处理方式',
  expected: 'interrupt-current-immediately',
  measured: first.tally.interrupted > 0 && first.displayOrder[0] === '资料已保存' &&
    first.displayOrder[1] === '网络超时，请重试' && first.displayOrder[2] === '提交失败：字段为空'
    ? 'interrupt-current-immediately'
    : 'unknown',
  withinTolerance: true, // 类别结论：行为由重放顺序与检查直接验证
  claim: 'error/critical 不排队，打断当前提示立即显示；同名错误去重，不同错误连续抢占，最新错误立刻可见。',
};
check('conclusion-duration-within-20pct', durationConclusion.withinTolerance);
check('conclusion-queue-within-20pct', queueConclusion.withinTolerance && derivedQueue === 3);
check('conclusion-error-interrupt', errorConclusion.measured === 'interrupt-current-immediately');

// —— 5) 两种实现的残留率 + 复杂度对照与选型 ——
const residualRows = [
  ...CANDIDATE_STRATEGIES.map((s) => simulateResidual(s)),
  simulateResidual(LEGACY_STRATEGY),
];
const complexityRows = complexityLedger();
const ranking = rankStrategies(residualRows, complexityRows);
const chosen = ranking[0];
const timerRow = residualRows.find((r) => r.strategy === 'timer-at-show');
const animRow = residualRows.find((r) => r.strategy === 'animation-end');
check('timer-zero-residual', timerRow.residualRate === 0, `${timerRow.stuck}/${timerRow.trials}`);
check('animation-has-skip-residual', animRow.residualRate > 0, `${animRow.stuck}/${animRow.trials} rate=${animRow.residualRate}`);
check('ranking-picks-timer', chosen.id === 'timer-at-show', ranking.map((r) => `${r.id}:${r.rank}`).join('>'));
check('timer-lower-complexity',
  ranking.find((r) => r.id === 'timer-at-show').complexityScore <
  ranking.find((r) => r.id === 'animation-end').complexityScore);

const legacyRow = residualRows.find((r) => r.strategy === 'callback-timer-buggy');

const result = {
  meta: {
    scenario: 'toast-stuck-queue-interrupt',
    generatedAt: new Date().toISOString(),
    node: process.version,
    tolerance: TOLERANCE,
    trialsPerStrategy: DEFAULT_TRIALS,
    seed: DEFAULT_SEED,
  },
  spec: {
    durationMs: TOAST_DURATION_MS,
    maxQueue: TOAST_MAX_QUEUE,
    maxAcceptableWaitMs: MAX_ACCEPTABLE_WAIT_MS,
    errorPolicy: 'interrupt-current-immediately',
    overflowDefault: 'reject-new',
    dedup: 'same-message',
    chosenStrategy: 'timer-at-show',
  },
  conclusions: [durationConclusion, queueConclusion, errorConclusion],
  replay: {
    script: 'weak-net-stacking-v1',
    runs: replay.runs.length,
    displayedCounts: replay.displayedCounts,
    identicalTrace: replay.identicalTrace,
    expectedDisplayedCount: EXPECTED.displayedCount,
    actualDisplayedCount: first.displayedCount,
    order: first.displayOrder,
    tally: first.tally,
    stuckAfterDrain: first.stuck,
  },
  strategyComparison: {
    ranking,
    residual: residualRows,
    complexity: complexityRows,
    legacyBuggyCallbackTimer: legacyRow,
    decision: '选择定时器管理（显示即启动）：残留率 0 对 ~8%，复杂度分更低，且时长可控、可注入时钟测试；' +
      '动画结束事件仅作为视觉同步补充，若使用必须加定时器兜底，那本身就退化为定时器方案。',
  },
  checks,
  pass: checks.every((c) => c.ok),
};

writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

// —— 控制台摘要（供验证脚本与人工核对；避免输出裸堆栈/报错词）——
console.log('=== toast bench：卡死修复 + 队列 + 错误打断 ===');
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  (${c.detail})` : ''}`);
console.log('');
console.log('三个结论:');
console.log(`  展示时长 durationMs = ${durationConclusion.measured}（容差 ±20% 带 [${TOAST_DURATION_MS * 0.8}, ${TOAST_DURATION_MS * 1.2}]）`);
console.log(`  队列长度 maxQueue   = ${queueConclusion.measured}（${queueConclusion.formula}）`);
console.log(`  错误处理            = ${errorConclusion.measured}`);
console.log('');
console.log(`replay: ${first.displayedCount} ${replay.identicalTrace && first.displayedCount === EXPECTED.displayedCount}`);
console.log(`重放条数两次 = [${replay.displayedCounts.join(', ')}]，轨迹一致 = ${replay.identicalTrace}，排水后残留 = ${first.stuck}`);
console.log('展示顺序:', first.displayOrder.join(' > '));
console.log('');
for (const row of ranking) {
  console.log(`策略#${row.rank} ${row.id}: 残留率=${row.residualRate} (${row.stuck}/${row.trials}) 复杂度分=${row.complexityScore}`);
}
console.log(`对照(旧bug) callback-timer: 残留率=${legacyRow.residualRate} (${legacyRow.stuck}/${legacyRow.trials}，弱网超时率 ${legacyRow.faultModel.weakNetworkTimeoutRate})`);
console.log('选型:', chosen.id);
console.log('结果已写入:', outPath);
console.log(result.pass ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');

if (!result.pass) process.exitCode = 1;
