import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDialogController } from '../src/controller.mjs';
import { createUiStatePersistence, createMemoryStorage, DEFAULT_STORAGE_KEY } from '../src/persistence.mjs';
import { PERCEIVED_FEEDBACK_MS, closeDurationMs, feedbackWithinBudget } from '../src/dialog.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('取消是同步本地关闭：返回时框已消失，上报在后台且不阻塞', async () => {
  let reportEntered = false;
  const gate = deferred();
  const ctrl = createDialogController({
    report: async () => {
      reportEntered = true;
      return gate.promise; // 模拟迟迟不回的服务端响应
    },
  });
  ctrl.open({ id: 'a', modal: true });

  const r = ctrl.cancel('a');

  // 同步断言：关闭结果立即返回，栈已空；语义是 cancel
  assert.equal(r.ok, true);
  assert.equal(r.closed, 'a');
  assert.equal(r.kind, 'cancel');
  assert.equal(r.source, 'cancel_button');
  assert.equal(r.depth, 0);
  assert.equal(r.withinBudget, true);
  assert.ok(r.localMs <= PERCEIVED_FEEDBACK_MS);
  // 此刻后台上报的微任务甚至还没执行
  assert.equal(reportEntered, false);

  await tick();
  assert.equal(reportEntered, true);
  assert.equal(ctrl.state.reports[r.reportId].status, 'pending');

  // 网络响应回来后上报落定，但关闭早在几百微秒前就完成了
  gate.resolve({ ok: true });
  await ctrl.whenReportsIdle();
  assert.equal(ctrl.state.reports[r.reportId].status, 'sent');
});

test('关闭耗时公式：T_close 等于本地更新耗时，不含网络 RTT', () => {
  assert.equal(closeDurationMs(0.25), 0.25);
  assert.equal(closeDurationMs(7), 7);
  assert.equal(feedbackWithinBudget(99), true);
  assert.equal(feedbackWithinBudget(100), true);
  assert.equal(feedbackWithinBudget(101), false);
});

test('本地耗时超过 100ms 预算时被显式标记（阈值分界可测）', () => {
  let t = 0;
  const fast = createDialogController({ hrnow: () => (t += 5) });
  fast.open({ id: 'a' });
  const rf = fast.cancel('a');
  assert.equal(rf.localMs, 5);
  assert.equal(rf.withinBudget, true);

  t = 0;
  const slow = createDialogController({ hrnow: () => (t += 150) });
  slow.open({ id: 'a' });
  const rs = slow.cancel('a');
  assert.equal(rs.localMs, 150);
  assert.equal(rs.withinBudget, false);
});

test('上报失败：重试耗尽后进入发件箱并弹出提示', async () => {
  let calls = 0;
  const toasts = [];
  const ctrl = createDialogController({
    reportRetries: 1, // 首次 + 1 次重试 = 2 次尝试
    report: async () => {
      calls += 1;
      if (calls < 3) throw new Error('network down');
      return { ok: true };
    },
    onToast: (notice) => toasts.push(notice),
  });
  ctrl.open({ id: 'a' });
  const r = ctrl.cancel('a');

  await ctrl.whenReportsIdle();
  assert.equal(calls, 2);
  assert.equal(ctrl.state.reports[r.reportId].status, 'failed');
  assert.equal(ctrl.state.outbox.length, 1);
  assert.equal(ctrl.state.notices.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].code, 'cancel_report_failed');
  // 对话框依然是关闭状态——失败提示绝不把框带回来
  assert.equal(ctrl.depth, 0);

  // 网络恢复后冲洗发件箱
  const flush = await ctrl.flushOutbox();
  assert.equal(flush.sent, 1);
  assert.equal(flush.left, 0);
  assert.equal(ctrl.state.reports[r.reportId].status, 'sent');
  assert.equal(ctrl.state.outbox.length, 0);
});

test('report 同步抛错也被接住，关闭与状态不受影响', async () => {
  const ctrl = createDialogController({
    reportRetries: 0,
    report: () => {
      throw new Error('sync boom');
    },
  });
  ctrl.open({ id: 'a' });
  const r = ctrl.cancel('a');
  assert.equal(r.ok, true);
  assert.equal(ctrl.depth, 0);
  await ctrl.whenReportsIdle();
  assert.equal(ctrl.state.outbox.length, 1);
  assert.equal(ctrl.state.notices.length, 1);
});

test('空栈取消与非栈顶关闭返回错误，且不调度上报', () => {
  let sends = 0;
  const ctrl = createDialogController({
    report: async () => {
      sends += 1;
    },
  });
  assert.equal(ctrl.cancel().reason, 'empty');

  ctrl.open({ id: 'a' });
  ctrl.open({ id: 'b' });
  const r = ctrl.cancel('a');
  assert.equal(r.reason, 'not_top');
  assert.equal(r.top, 'b');
  assert.equal(ctrl.depth, 2);
  assert.equal(sends, 0);
});

test('重复打开被拒；勾选草稿与显式偏好分离，关闭清草稿但保留偏好', async () => {
  const ctrl = createDialogController();
  assert.equal(ctrl.open({ id: 'a', modal: true }).ok, true);
  assert.equal(ctrl.open({ id: 'a' }).reason, 'already_open');

  assert.equal(ctrl.toggleDraft('a', 'dontAskAgain', true).ok, true);
  assert.equal(ctrl.state.drafts.a.dontAskAgain, true);
  // 勾选变化本身不写偏好
  assert.equal(ctrl.getPref('dontAskAgain'), null);

  assert.equal(ctrl.rememberPref('dontAskAgain', true).ok, true);
  assert.equal(ctrl.getPref('dontAskAgain'), true);

  const r = ctrl.cancel('a');
  assert.equal(r.ok, true);
  assert.equal(ctrl.state.drafts.a, undefined);
  assert.equal(ctrl.getPref('dontAskAgain'), true); // 长期偏好不随对话框关闭消失
  await ctrl.whenReportsIdle();
});

test('关闭后自动持久化：落盘载荷只有白名单字段，不含栈与勾选草稿', () => {
  const storage = createMemoryStorage();
  const persistence = createUiStatePersistence({ storage, now: () => 1234 });
  const ctrl = createDialogController({ persistence, now: () => 1234 });

  ctrl.open({ id: 'a', modal: true });
  ctrl.toggleDraft('a', 'dontAskAgain', true);
  ctrl.cancel('a');

  const raw = storage.getItem(DEFAULT_STORAGE_KEY);
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed).sort(), ['nav', 'prefs', 'savedAt', 'version']);
  assert.equal(parsed.savedAt, 1234);
  assert.equal(raw.includes('dontAskAgain'), false);
  assert.equal(raw.includes('"stack"'), false);
  assert.equal(raw.includes('dialogOpen'), false);
});

test('进程重建：新控制器从存储恢复，对话框不复活、显式偏好保留', async () => {
  const storage = createMemoryStorage();
  const p1 = createUiStatePersistence({ storage });
  const c1 = createDialogController({ persistence: p1 });
  c1.open({ id: 'a' });
  c1.toggleDraft('a', 'dontAskAgain', true);
  c1.rememberPref('dontAskAgain', true);
  c1.confirm('a');
  await c1.whenReportsIdle();

  // 模拟系统重建：全新控制器 + 同一存储
  const p2 = createUiStatePersistence({ storage });
  const c2 = createDialogController({ persistence: p2 });
  const res = c2.restoreFromPersistence();
  assert.equal(res.ok, true);
  assert.equal(c2.depth, 0);
  assert.deepEqual(c2.state.stack, []);
  assert.deepEqual(c2.state.drafts, {});
  assert.equal(c2.getPref('dontAskAgain'), true);
});

test('无持久化时恢复返回 no_persistence', () => {
  const ctrl = createDialogController();
  assert.equal(ctrl.restoreFromPersistence().reason, 'no_persistence');
});
