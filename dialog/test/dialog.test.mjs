
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDialogStack, confirmResult } from '../src/dialog.mjs';

test('打开对话框', () => {
  const s = createDialogStack();
  assert.equal(s.open({ id: 'a' }).depth, 1);
});
test('重复打开被拒', () => {
  const s = createDialogStack();
  s.open({ id: 'a' });
  assert.equal(s.open({ id: 'a' }).reason, 'already_open');
});
test('关闭栈顶', () => {
  const s = createDialogStack();
  s.open({ id: 'a' });
  assert.equal(s.close().closed, 'a');
});
test('不能从中间关闭', () => {
  const s = createDialogStack();
  s.open({ id: 'a' }); s.open({ id: 'b' });
  assert.equal(s.close('a').reason, 'not_top');
});
test('空栈关闭报错', () => {
  assert.equal(createDialogStack().close().reason, 'empty');
});
test('有对话框时返回关对话框', () => {
  const s = createDialogStack();
  s.open({ id: 'a' });
  assert.equal(s.onBack().action, 'close_dialog');
});
test('无对话框时返回退出页面', () => {
  assert.equal(createDialogStack().onBack().action, 'navigate_back');
});
test('模态标记', () => {
  const s = createDialogStack();
  s.open({ id: 'a', modal: true });
  assert.equal(s.modal, true);
});

test('确认', () => {
  assert.equal(confirmResult('ok').confirmed, true);
});
test('取消', () => {
  assert.equal(confirmResult('cancel').cancelled, true);
});
test('两者都不是', () => {
  const r = confirmResult('dismiss');
  assert.equal(r.confirmed, false);
  assert.equal(r.cancelled, false);
});
