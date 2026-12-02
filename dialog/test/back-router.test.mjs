import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDialogController } from '../src/controller.mjs';
import { createBackRouter, createPlatformBackBus } from '../src/back-router.mjs';
import { createNavStack } from '../../nav/src/nav.mjs';

const immediate = async () => ({ ok: true });

test('路径A：页面收到返回，先关对话框（back_page/dismiss），再返回才导航', async () => {
  const nav = createNavStack();
  nav.push('/tasks'); // 深度 2
  const ctrl = createDialogController({ report: immediate });
  const router = createBackRouter(ctrl, { nav });
  const bus = createPlatformBackBus({ mode: 'page-event', controller: ctrl });
  router.attach(bus);

  ctrl.open({ id: 'a', modal: true });
  const p1 = bus.pressBack();
  assert.equal(p1.channel, 'page-back');
  assert.equal(p1.results[0].handled, true);
  assert.equal(p1.results[0].action, 'close_dialog');
  assert.equal(p1.results[0].id, 'a');
  assert.equal(p1.results[0].result.source, 'back_page');
  assert.equal(p1.results[0].result.kind, 'dismiss');
  assert.equal(ctrl.depth, 0);
  assert.equal(nav.depth, 2); // 第一次返回没有动导航栈

  const p2 = bus.pressBack();
  assert.equal(p2.results[0].action, 'navigate_back');
  assert.equal(p2.results[0].via, 'nav');
  assert.equal(nav.depth, 1); // 第二次才退出页面
  await ctrl.whenReportsIdle();
});

test('路径A无导航栈时调用 exitPage 回调', () => {
  let exited = 0;
  const ctrl = createDialogController();
  const router = createBackRouter(ctrl, { exitPage: () => (exited += 1) });
  const r = router.pageBack();
  assert.equal(r.action, 'navigate_back');
  assert.equal(r.via, 'exit');
  assert.equal(exited, 1);
});

test('路径B：系统先关对话框，平台回调同步栈（system_back/dismiss）', async () => {
  const ctrl = createDialogController({ report: immediate });
  const router = createBackRouter(ctrl);
  const bus = createPlatformBackBus({ mode: 'system-dismiss', controller: ctrl });
  router.attach(bus);

  ctrl.open({ id: 'b', modal: true });
  const p1 = bus.pressBack();
  assert.equal(p1.channel, 'system-dialog-dismiss');
  assert.equal(p1.handled, true);
  assert.equal(p1.id, 'b');
  assert.equal(p1.results[0].action, 'system_close_dialog');
  assert.equal(p1.results[0].result.source, 'system_back');
  assert.equal(ctrl.depth, 0);
  await ctrl.whenReportsIdle();
});

test('路径B迟到回调与路径A竞争：幂等，只上报一次', async () => {
  let sends = 0;
  const ctrl = createDialogController({
    report: async () => {
      sends += 1;
    },
  });
  ctrl.open({ id: 'c' });

  const viaPage = ctrl.handlePageBack(); // 路径 A 先赢
  assert.equal(viaPage.action, 'close_dialog');
  const lateSystem = ctrl.notifySystemDismiss('c'); // 路径 B 的迟到通知
  assert.equal(lateSystem.action, 'already_closed');
  const backAgain = ctrl.handlePageBack();
  assert.equal(backAgain.action, 'navigate_back');

  await ctrl.whenReportsIdle();
  assert.equal(sends, 1);
  assert.equal(Object.keys(ctrl.state.reports).length, 1);
});

test('旧的单路径实现：系统吞掉返回事件时默认退出页面，对话框仍在后台', () => {
  let exits = 0;
  const ctrl = createDialogController();
  const router = createBackRouter(ctrl);
  const bus = createPlatformBackBus({
    mode: 'system-dismiss',
    controller: ctrl,
    defaultExit: () => (exits += 1),
  });
  // 旧代码只把页面拦截器挂到 page 通道，没有系统关闭回调
  bus.onPageBack(() => router.pageBack());

  ctrl.open({ id: 'legacy', modal: true });
  const p = bus.pressBack();
  assert.equal(p.channel, 'system-dialog-dismiss');
  assert.equal(p.handled, false); // 系统通道没有处理者
  assert.equal(exits, 1); // 平台执行默认退出
  assert.equal(ctrl.depth, 1); // 我们的对话框还留在状态里
  assert.equal(ctrl.top.id, 'legacy');
});

test('system-dismiss 平台上对话框关闭后，第二次返回落到页面通道', async () => {
  const nav = createNavStack();
  nav.push('/y');
  const ctrl = createDialogController({ report: immediate });
  const router = createBackRouter(ctrl, { nav });
  const bus = createPlatformBackBus({ mode: 'system-dismiss', controller: ctrl });
  router.attach(bus);

  ctrl.open({ id: 'd' });
  bus.pressBack(); // 第一次：系统通道关框
  const p2 = bus.pressBack(); // 第二次：无框 → 页面通道退出
  assert.equal(p2.channel, 'page-back');
  assert.equal(p2.results[0].action, 'navigate_back');
  assert.equal(nav.depth, 1);
  await ctrl.whenReportsIdle();
});

test('detach 注销后总线不再路由到该 router', () => {
  const ctrl = createDialogController();
  const router = createBackRouter(ctrl);
  const bus = createPlatformBackBus({ mode: 'page-event', controller: ctrl });
  const off = router.attach(bus);

  ctrl.open({ id: 'e' });
  off();
  const p = bus.pressBack();
  assert.equal(p.results.length, 0);
  assert.equal(ctrl.depth, 1);
});

test('系统回调一个不在栈中的 id 返回 already_closed', () => {
  const ctrl = createDialogController();
  assert.equal(ctrl.notifySystemDismiss('ghost').action, 'already_closed');
  ctrl.open({ id: 'a' });
  ctrl.open({ id: 'b' });
  const r = ctrl.notifySystemDismiss('a'); // 非栈顶
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_top');
});
