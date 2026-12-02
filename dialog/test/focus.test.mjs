import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFocusManager, createDialogFocusScope } from '../src/focus.mjs';

test('焦点初始为空，设置可聚焦元素后落在第一个', () => {
  const fm = createFocusManager();
  assert.equal(fm.focused, null);
  const r = fm.setFocusables(['cancel', 'checkbox', 'confirm']);
  assert.equal(r.count, 3);
  assert.equal(fm.focused, 'cancel');
  assert.deepEqual(fm.focusables, ['cancel', 'checkbox', 'confirm']);
});

test('Tab 正向循环、Shift+Tab 反向循环且不越出对话框', () => {
  const fm = createFocusManager();
  fm.setFocusables(['a', 'b', 'c']);
  assert.equal(fm.tab().focused, 'b');
  assert.equal(fm.tab().focused, 'c');
  assert.equal(fm.tab().focused, 'a'); // 末尾回开头
  assert.equal(fm.tab(true).focused, 'c'); // 反向从开头跳末尾
  assert.equal(fm.tab(true).focused, 'b');
  assert.equal(fm.tab(true).focused, 'a');
  assert.equal(fm.tab(true).focused, 'c');
});

test('直接 focus 未知元素被拒', () => {
  const fm = createFocusManager();
  fm.setFocusables(['a']);
  assert.equal(fm.focus('ghost').ok, false);
  assert.equal(fm.focus('ghost').reason, 'not_focusable');
  assert.equal(fm.focus('a').ok, true);
});

test('空焦点列表 tab 报错而不是抛异常', () => {
  const fm = createFocusManager();
  assert.equal(fm.tab().reason, 'empty');
  assert.equal(fm.tab(true).reason, 'empty');
  assert.equal(fm.focusFirst().reason, 'empty');
});

test('外部触发焦点可记住并在关闭后归还', () => {
  const scope = createDialogFocusScope();
  const opened = scope.onOpen({ triggerId: 'cancel-btn', focusableIds: ['cancel', 'confirm'] });
  assert.equal(opened.focused, 'cancel');
  assert.equal(scope.fm.externalFocus, 'cancel-btn');
  scope.fm.tab(); // cancel → confirm
  assert.equal(scope.fm.focused, 'confirm');
  const closed = scope.onClose();
  assert.equal(closed.ok, true);
  assert.equal(closed.focused, 'cancel-btn');
  assert.equal(scope.fm.externalFocus, null);
});

test('没有外部焦点时归还返回 no_saved_focus', () => {
  const scope = createDialogFocusScope();
  scope.onOpen({ focusableIds: ['a'] });
  assert.equal(scope.onClose().reason, 'no_saved_focus');
});
