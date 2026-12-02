import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUiStore, replayEvents, initialUiState } from '../src/ui-state.mjs';

// 一串有代表性的操作事件：开框 → 勾草稿 → 记偏好 → 取消关闭 → 上报成功
function script() {
  return [
    { type: 'open', dlg: { id: 'a', modal: true, title: '取消？' } },
    { type: 'toggle-draft', id: 'a', key: 'dontAskAgain', value: true },
    { type: 'remember-pref', key: 'dontAskAgain', value: true },
    { type: 'close', id: 'a', source: 'cancel_button', kind: 'cancel', at: 100, reportId: 'close-1' },
    { type: 'report-status', reportId: 'close-1', status: 'sent', attempts: 1 },
  ];
}

test('事件逐次 dispatch 与一次性 replay 得到同一状态', () => {
  const store = createUiStore();
  for (const e of script()) store.dispatch(e);
  const replayed = replayEvents(script());
  assert.deepEqual(replayed, store.state);
  assert.equal(store.log().length, 5);
});

test('同一串事件重放两次，状态逐字段相同（无时钟/随机参与）', () => {
  assert.deepEqual(replayEvents(script()), replayEvents(script()));
});

test('reducer 对非法/越序事件保持状态不变', () => {
  const s0 = initialUiState();
  assert.equal(replayEvents([{ type: 'close', id: 'ghost' }], s0), s0); // 空栈关闭
  assert.equal(replayEvents([{ type: 'toggle-draft', id: 'ghost', key: 'x', value: 1 }], s0), s0);
  assert.equal(replayEvents([{ type: 'unknown-event' }], s0), s0);
  assert.equal(replayEvents([null], s0), s0);
});

test('close 只能关栈顶：非栈顶 id 被忽略', () => {
  const state = replayEvents([
    { type: 'open', dlg: { id: 'a' } },
    { type: 'open', dlg: { id: 'b' } },
    { type: 'close', id: 'a' }, // a 不是栈顶
  ]);
  assert.equal(state.stack.length, 2);
  assert.equal(state.stack.at(-1).id, 'b');
});

test('restore 事件清空栈与草稿，只保留载荷中的偏好', () => {
  const state = replayEvents([
    { type: 'open', dlg: { id: 'a' } },
    { type: 'toggle-draft', id: 'a', key: 'dontAskAgain', value: true },
    { type: 'remember-pref', key: 'dontAskAgain', value: true },
    { type: 'restore', payload: { version: 1, prefs: { dontAskAgain: true } } },
  ]);
  assert.equal(state.stack.length, 0);
  assert.deepEqual(state.drafts, {});
  assert.equal(state.prefs.dontAskAgain, true);
});

test('重复 open 同一 id 被 reducer 忽略', () => {
  const state = replayEvents([
    { type: 'open', dlg: { id: 'a' } },
    { type: 'open', dlg: { id: 'a' } },
  ]);
  assert.equal(state.stack.length, 1);
});

test('notice 最多保留 20 条', () => {
  const events = [];
  for (let i = 0; i < 25; i += 1) events.push({ type: 'notice', notice: { id: `n${i}` } });
  const state = replayEvents(events);
  assert.equal(state.notices.length, 20);
  assert.equal(state.notices[0].id, 'n5');
  assert.equal(state.notices.at(-1).id, 'n24');
});

test('订阅者在每次 dispatch 后收到新状态', () => {
  const store = createUiStore();
  const seen = [];
  const off = store.subscribe((s) => seen.push(s.seq));
  store.dispatch({ type: 'remember-pref', key: 'k', value: 1 });
  store.dispatch({ type: 'remember-pref', key: 'k', value: 2 });
  assert.deepEqual(seen, [1, 2]);
  off();
  store.dispatch({ type: 'remember-pref', key: 'k', value: 3 });
  assert.deepEqual(seen, [1, 2]);
});
