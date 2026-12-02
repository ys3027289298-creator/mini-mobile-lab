// 端到端可复现场景引擎：把题目中的整条事故链编成确定性脚本，
// 同时产出「三个结论」的核验数据与选型评分，供 bench CLI 写 JSON、供 node:test 断言。
//
// 三个结论：
//   1. 关闭时机：取消只做本地同步提交（T_close = 本地状态更新耗时），
//      5000ms 的网络往返在关闭之后，不阻塞界面；本地提交实测远低于 100ms 感知阈值。
//   2. 状态保存范围：载荷只含显式偏好与导航；对话框栈/打开标志/勾选草稿被排除，
//      重建后对话框不复活、勾选不残留；显式「不再提示」偏好跨重建保留。
//   3. 返回处理路径：页面收到事件（A）与系统先关对话框（B）两条路径都正确收敛，
//      竞争回调幂等不重复上报；旧的单路径实现会复现「直接退出、框留在后台」。
// 另外：同一串主脚本在两个独立世界各跑一遍，控制器快照与事件日志逐字段相同。

import assert from 'node:assert/strict';
import { createNavStack } from '../../nav/src/nav.mjs';
import {
  PERCEIVED_FEEDBACK_MS,
  closeDurationMs,
} from './dialog.mjs';
import { createDialogController } from './controller.mjs';
import { createBackRouter, createPlatformBackBus } from './back-router.mjs';
import { createUiStatePersistence, createMemoryStorage, DEFAULT_STORAGE_KEY } from './persistence.mjs';
import { replayEvents, shouldShowReminder } from './ui-state.mjs';
import { chooseDialogStrategy, chooseModality } from './choice.mjs';
import { createDialogFocusScope } from './focus.mjs';

const TOLERANCE = 0.2; // 结论数值的允许误差带（两成）

function createClock(start = 2_000_000) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
      return t;
    },
    get t() {
      return t;
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 排空当前微任务队列（setImmediate 是宏任务，回调时所有已排队微任务都已跑完）。
// 控制器的上报在 reportChain 的微任务里才真正调用 sender，脚本必须先 tick 一次，
// 才能拿到「在途的慢请求」deferred。
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 脚本化上报器：task-1 的取消上报挂起成受控 deferred（模拟弱网 5000ms RTT），
// 其余上报立即成功。两个重放世界使用完全相同的脚本行为。
function createScriptedSender() {
  const calls = [];
  const slow = [];
  const sender = async (rec) => {
    calls.push(rec);
    if (rec.dialogId === 'task-1') {
      const d = createDeferred();
      slow.push({ d, rec });
      return d.promise;
    }
    return { ok: true, echo: rec.reportId };
  };
  return {
    sender,
    calls,
    pendingSlow: () => slow.length,
    async resolveSlow() {
      const pending = slow.splice(0);
      for (const s of pending) s.d.resolve({ ok: true, simulatedRttMs: 5000 });
    },
  };
}

function buildReplayWorld() {
  const clock = createClock();
  const storage = createMemoryStorage();
  const persistence = createUiStatePersistence({ storage, key: DEFAULT_STORAGE_KEY, now: clock.now });
  const sender = createScriptedSender();
  const toasts = [];
  const events = [];
  const ctrl = createDialogController({
    report: sender.sender,
    now: clock.now,
    persistence,
    onToast: (notice) => toasts.push(notice),
    onEvent: (e) => events.push(e),
  });
  return { clock, storage, persistence, sender, toasts, events, ctrl };
}

function rebuildFromStorage(storage, clock) {
  const persistence = createUiStatePersistence({ storage, key: DEFAULT_STORAGE_KEY, now: clock.now });
  const ctrl = createDialogController({ persistence, now: clock.now });
  return { persistence, ctrl };
}

// 主故事脚本：取消卡死修复 → 关闭后保存 → 销毁重建不复活 → 勾选残留 vs 显式偏好
async function playMainStory(w) {
  const trace = [];
  const log = (step, extra = {}) =>
    trace.push({ step, t: w.clock.t, depth: w.ctrl.depth, top: w.ctrl.top?.id ?? null, ...extra });

  w.clock.advance(100);
  w.ctrl.open({ id: 'task-1', modal: true, title: '取消下载？' });
  log('open-task-1');

  w.clock.advance(50);
  w.ctrl.toggleDraft('task-1', 'dontAskAgain', true); // 勾选「不再提示」——仅草稿
  log('check-dont-ask-draft');

  // 点取消：同步本地关闭；网络上报在后台微任务里启动
  const cancelResult = w.ctrl.cancel('task-1');
  const reportStatusAtClose = w.ctrl.state.reports[cancelResult.reportId]?.status;
  // 同步返回的瞬间：栈已空、close 归约已把报告记为 pending——关闭完全没等网络
  const closedBeforeAck = w.ctrl.depth === 0 && reportStatusAtClose === 'pending';
  log('click-cancel', {
    localMs: Number(cancelResult.localMs.toFixed(4)),
    withinBudget: cancelResult.withinBudget,
    reportStatusAtClose,
  });

  // 让后台上报启动：慢请求此刻挂在途中（模拟弱网 RTT 5000ms，响应迟迟不回）
  await tick();
  const slowRequestInFlight = w.sender.pendingSlow() === 1;
  log('cancel-report-in-flight', { slowRequestInFlight });

  // 5000ms 后网络响应才回来
  w.clock.advance(5000);
  await w.sender.resolveSlow();
  await w.ctrl.whenReportsIdle();
  const reportStatusAfterAck = w.ctrl.state.reports[cancelResult.reportId]?.status;
  log('network-ack-after-5000ms', { reportStatusAfterAck });

  // 关闭后保存（控制器在 close 时已自动保存一次，这里再模拟系统 onStop）
  w.persistence.save(w.ctrl.state, { at: w.clock.now() });
  const rawAfterCloseSave = w.storage.getItem(DEFAULT_STORAGE_KEY);
  const checkboxLeakInPayload = rawAfterCloseSave.includes('dontAskAgain');
  log('save-after-close', { checkboxLeakInPayload });

  // 系统内存紧张销毁后台页面；用户切回，按保存状态重建
  const rebuilt1 = rebuildFromStorage(w.storage, w.clock);
  const restore1 = rebuilt1.ctrl.restoreFromPersistence();
  log('rebuild-restore-1', {
    restoreOk: restore1.ok,
    depth: rebuilt1.ctrl.depth,
    drafts: Object.keys(rebuilt1.ctrl.state.drafts),
    prefs: rebuilt1.ctrl.state.prefs,
  });

  // 第二个对话框：勾选 + 明确确认 → 偏好被显式记住
  w.clock.advance(200);
  w.ctrl.open({ id: 'remind-1', modal: true, title: '每日提醒' });
  w.ctrl.toggleDraft('remind-1', 'dontAskAgain', true);
  w.ctrl.rememberPref('dontAskAgain', true); // 业务层在「带着勾选点主按钮」时提交
  const confirmResult = w.ctrl.confirm('remind-1');
  await w.ctrl.whenReportsIdle();
  w.persistence.save(w.ctrl.state, { at: w.clock.now() });
  log('confirm-and-remember-pref', { closed: confirmResult.closed, pref: w.ctrl.getPref('dontAskAgain') });

  // 再次销毁重建
  const rebuilt2 = rebuildFromStorage(w.storage, w.clock);
  const restore2 = rebuilt2.ctrl.restoreFromPersistence();
  log('rebuild-restore-2', {
    restoreOk: restore2.ok,
    depth: rebuilt2.ctrl.depth,
    dontAskAgain: rebuilt2.ctrl.getPref('dontAskAgain'),
    shouldShowReminder: shouldShowReminder(rebuilt2.ctrl.state.prefs),
  });

  return {
    trace,
    cancelResult,
    closedBeforeAck,
    slowRequestInFlight,
    reportStatusAfterAck,
    checkboxLeakInPayload,
    restore1,
    rebuilt1,
    restore2,
    rebuilt2,
    confirmResult,
  };
}

function deepEqual(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

function compareReplays(worldA, worldB) {
  const snapshotA = worldA.ctrl.snapshot();
  const snapshotB = worldB.ctrl.snapshot();
  const logA = worldA.ctrl.log();
  const logB = worldB.ctrl.log();
  const replayedFromLogA = replayEvents(logA);
  return {
    runs: 2,
    identicalSnapshot: deepEqual(snapshotA, snapshotB),
    identicalEventLog: deepEqual(logA, logB),
    logReplayMatchesSnapshot: deepEqual(replayedFromLogA, snapshotA),
    eventCount: logA.length,
  };
}

const immediateSender = async () => ({ ok: true });

// 返回双路径：两种系统投递模式 + 旧单路径复现 + 竞争幂等
async function verifyBackPaths() {
  const traces = [];

  // 路径 A：返回事件到达页面
  {
    const nav = createNavStack();
    nav.push('/tasks'); // 根 / → /tasks，深度 2
    const ctrl = createDialogController({ report: immediateSender, now: createClock(5000).now });
    const router = createBackRouter(ctrl, { nav });
    const bus = createPlatformBackBus({ mode: 'page-event', controller: ctrl });
    router.attach(bus);
    ctrl.open({ id: 'back-a', modal: true });
    const p1 = bus.pressBack();
    const p2 = bus.pressBack();
    await ctrl.whenReportsIdle();
    traces.push({
      scenario: 'page-receives-back',
      firstPress: { channel: p1.channel, action: p1.results[0]?.action, id: p1.results[0]?.id, source: p1.results[0]?.result?.source },
      secondPress: { channel: p2.channel, action: p2.results[0]?.action, via: p2.results[0]?.via, navDepth: nav.depth },
      dialogDepthAfter: ctrl.depth,
    });
  }

  // 路径 B：系统先关对话框；第二次返回无框，落到页面退出
  {
    const nav = createNavStack();
    nav.push('/tasks');
    const ctrl = createDialogController({ report: immediateSender, now: createClock(6000).now });
    const router = createBackRouter(ctrl, { nav });
    const bus = createPlatformBackBus({ mode: 'system-dismiss', controller: ctrl });
    router.attach(bus);
    ctrl.open({ id: 'back-b', modal: true });
    const p1 = bus.pressBack();
    const p2 = bus.pressBack();
    await ctrl.whenReportsIdle();
    traces.push({
      scenario: 'system-dismisss-dialog',
      firstPress: { channel: p1.channel, handled: p1.handled, action: p1.results[0]?.action, id: p1.results[0]?.id, source: p1.results[0]?.result?.source },
      secondPress: { channel: p2.channel, action: p2.results[0]?.action, via: p2.results[0]?.via, navDepth: nav.depth },
      dialogDepthAfter: ctrl.depth,
    });
  }

  // 旧实现对照：只挂页面拦截；在「系统吞事件」的平台上，系统通道没有处理者 → 默认退出，框还在
  let legacyDefaultExits = 0;
  {
    const ctrl = createDialogController({ report: immediateSender, now: createClock(7000).now });
    const router = createBackRouter(ctrl);
    const bus = createPlatformBackBus({
      mode: 'system-dismiss',
      controller: ctrl,
      defaultExit: () => {
        legacyDefaultExits += 1;
      },
    });
    bus.onPageBack(() => router.pageBack()); // 旧代码：只有页面拦截这一条路
    ctrl.open({ id: 'legacy-d', modal: true });
    const p1 = bus.pressBack();
    traces.push({
      scenario: 'legacy-page-only',
      firstPress: { channel: p1.channel, handled: p1.handled, defaultExits: legacyDefaultExits },
      dialogStillOpen: ctrl.depth === 1,
      topId: ctrl.top?.id ?? null,
    });
  }

  // 竞争：路径 A 先关，路径 B 的迟到回调必须幂等，且只上报一次
  let reportSends = 0;
  {
    const ctrl = createDialogController({
      report: async () => {
        reportSends += 1;
        return { ok: true };
      },
    });
    ctrl.open({ id: 'race', modal: true });
    const viaPage = ctrl.handlePageBack();
    const lateSystem = ctrl.notifySystemDismiss('race');
    const backAgain = ctrl.handlePageBack();
    await ctrl.whenReportsIdle();
    traces.push({
      scenario: 'race-idempotent',
      pageCloseAction: viaPage.action,
      lateSystemAction: lateSystem.action,
      secondBackAction: backAgain.action,
      reportSends,
      reportCount: Object.keys(ctrl.state.reports).length,
    });
  }

  return { traces, legacyDefaultExits };
}

// 真实测量本地同步提交耗时（与网络完全无关），取中位数/P99。
// 样本数取 300：本地提交是一次小状态归约，300 个样本的分位数已足够说明
// 它相对 100ms 阈值有两个数量级以上的余量；不在单控制器里堆数千条报告记录。
async function microbenchLocalCommit(iterations = 300) {
  const ctrl = createDialogController({ report: immediateSender });
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const id = `bench-${i}`;
    ctrl.open({ id, modal: true });
    const r = ctrl.cancel(id);
    samples.push(r.localMs);
  }
  await ctrl.whenReportsIdle(); // 排空后台上报链，避免悬空微任务
  const sorted = [...samples].sort((a, b) => a - b);
  const quantile = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const round4 = (n) => Number(n.toFixed(4));
  return {
    iterations,
    medianMs: round4(quantile(0.5)),
    p99Ms: round4(quantile(0.99)),
    maxMs: round4(sorted[sorted.length - 1]),
    budgetMs: PERCEIVED_FEEDBACK_MS,
    allWithinBudget: samples.every((ms) => ms <= PERCEIVED_FEEDBACK_MS),
  };
}

// 焦点编排小场景
function verifyFocus() {
  const scope = createDialogFocusScope();
  scope.onOpen({ triggerId: 'cancel-btn', focusableIds: ['cancel', 'dont-ask', 'confirm'] });
  const first = scope.fm.focused;
  const tab1 = scope.fm.tab(false).focused; // cancel → dont-ask
  const tab2 = scope.fm.tab(false).focused; // dont-ask → confirm
  const tab3 = scope.fm.tab(false).focused; // confirm → wrap cancel
  const shift = scope.fm.tab(true).focused; // cancel → confirm（反向 wrap）
  const closed = scope.onClose(); // 归还 cancel-btn
  return { first, tab1, tab2, tab3, shift, restore: closed };
}

export async function runDialogScenario() {
  // 同一串主脚本重放两次（两个独立世界）
  const worldA = buildReplayWorld();
  const storyA = await playMainStory(worldA);
  await worldA.ctrl.whenReportsIdle();
  const worldB = buildReplayWorld();
  const storyB = await playMainStory(worldB);
  await worldB.ctrl.whenReportsIdle();
  const replay = compareReplays(worldA, worldB);

  const back = await verifyBackPaths();
  const timing = await microbenchLocalCommit();
  const focus = verifyFocus();
  const strategy = chooseDialogStrategy();
  const strategyBare = chooseDialogStrategy({ safeguardsFor: () => [] });
  const modality = chooseModality({ requiresDecision: true, destructive: false });

  const checks = [
    { name: 'cancel-closes-locally-before-network', ok: storyA.cancelResult.ok === true && storyA.closedBeforeAck === true && storyA.slowRequestInFlight === true },
    { name: 'close-duration-formula-excludes-rtt', ok: closeDurationMs(7) === 7 && storyA.reportStatusAfterAck === 'sent' },
    // 用分位数做预算判定，避免高负载下单个样本被 OS 调度抢占而误报；
    // max/allWithinBudget 仍作为原始测量数据保留在结果里。
    { name: 'local-commit-under-100ms-budget', ok: timing.p99Ms <= PERCEIVED_FEEDBACK_MS && timing.medianMs <= PERCEIVED_FEEDBACK_MS },
    { name: 'payload-excludes-checkbox-residue', ok: storyA.checkboxLeakInPayload === false },
    { name: 'restore-does-not-resurrect-dialog', ok: storyA.restore1.ok === true && storyA.rebuilt1.ctrl.depth === 0 && Object.keys(storyA.rebuilt1.ctrl.state.drafts).length === 0 },
    { name: 'explicit-dont-ask-pref-survives-restore', ok: storyA.restore2.ok === true && storyA.rebuilt2.ctrl.getPref('dontAskAgain') === true },
    { name: 'same-script-twice-same-ui-state', ok: replay.identicalSnapshot && replay.identicalEventLog && replay.logReplayMatchesSnapshot },
    { name: 'back-path-a-closes-dialog-then-navigates', ok: back.traces[0].firstPress.action === 'close_dialog' && back.traces[0].secondPress.action === 'navigate_back' && back.traces[0].secondPress.navDepth === 1 && back.traces[0].dialogDepthAfter === 0 },
    { name: 'back-path-b-system-dismiss-converges', ok: back.traces[1].firstPress.channel === 'system-dialog-dismiss' && back.traces[1].firstPress.action === 'system_close_dialog' && back.traces[1].secondPress.action === 'navigate_back' && back.traces[1].secondPress.navDepth === 1 },
    { name: 'legacy-single-path-bug-reproduced', ok: back.traces[2].dialogStillOpen === true && back.traces[2].firstPress.defaultExits === 1 },
    { name: 'back-race-idempotent-no-duplicate-report', ok: back.traces[3].lateSystemAction === 'already_closed' && back.traces[3].reportSends === 1 && back.traces[3].reportCount === 1 },
    { name: 'focus-trap-cycles-and-restores', ok: focus.first === 'cancel' && focus.tab1 === 'dont-ask' && focus.tab2 === 'confirm' && focus.tab3 === 'cancel' && focus.shift === 'confirm' && focus.restore.focused === 'cancel-btn' },
    { name: 'strategy-selects-custom-with-safeguards', ok: strategy.chosen === 'custom-overlay' && strategy.rows.find((r) => r.id === 'custom-overlay').feasible === true },
    { name: 'strategy-falls-back-to-native-without-safeguards', ok: strategyBare.chosen === 'native' && strategyBare.noFeasible === false },
    { name: 'decision-dialog-is-modal', ok: modality.modality === 'modal' },
  ];

  const pass = checks.every((c) => c.ok);

  return {
    meta: {
      scenario: 'dialog-cancel-close-restore-back',
      generatedAt: new Date().toISOString(),
      tolerance: TOLERANCE,
      node: process.version,
    },
    spec: {
      perceivedFeedbackMs: PERCEIVED_FEEDBACK_MS,
      closeFormula: 'T_close = T_local_commit；T_rtt 不计入',
      persistInclude: ['prefs', 'nav'],
      persistExclude: ['stack', 'drafts', 'notices', 'reports', 'outbox'],
      backPaths: 2,
    },
    conclusions: [
      {
        id: 'close-timing',
        claim: '取消后本地同步关闭，关闭耗时等于本地状态更新耗时；网络往返在关闭之后，超过 100ms 感知阈值的本地反馈不允许等待网络',
        thresholdMs: PERCEIVED_FEEDBACK_MS,
        measured: {
          localCommitMedianMs: timing.medianMs,
          localCommitP99Ms: timing.p99Ms,
          localCommitMaxMs: timing.maxMs,
          scriptedNetworkRttMs: 5000,
          closedBeforeNetworkAck: storyA.closedBeforeAck,
          slowRequestInFlightAfterClose: storyA.slowRequestInFlight,
          reportStatusAfterAck: storyA.reportStatusAfterAck,
        },
        check: checks[2],
      },
      {
        id: 'persist-scope',
        claim: '保存范围是显式偏好 + 导航栈；对话框栈/打开标志/勾选草稿等瞬态状态排除，重建不复活、勾选不残留',
        measured: {
          checkboxLeakInPayload: storyA.checkboxLeakInPayload,
          restore1Depth: storyA.rebuilt1.ctrl.depth,
          restore1Prefs: storyA.restore1.prefs,
          restore2DontAskAgain: storyA.rebuilt2.ctrl.getPref('dontAskAgain'),
          reminderShownAfterPref: shouldShowReminder(storyA.rebuilt2.ctrl.state.prefs),
        },
        check: checks[3] && checks[4] && checks[5],
      },
      {
        id: 'back-paths',
        claim: '返回同时覆盖页面收到事件与系统先关对话框两条路径，汇合到幂等关闭；单路径旧实现会直接退出并留下后台对话框',
        measured: {
          paths: 2,
          traces: back.traces,
          legacyDefaultExits: back.legacyDefaultExits,
        },
        check: checks[7] && checks[8] && checks[9] && checks[10],
      },
    ],
    replay,
    timing,
    focus,
    back: back.traces,
    strategyChoice: strategy,
    strategyBare,
    modality,
    storyTraceA: storyA.trace,
    checks,
    pass,
  };
}
