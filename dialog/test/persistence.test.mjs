import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUiStatePersistence, createMemoryStorage } from '../src/persistence.mjs';
import {
  initialUiState,
  buildRestorePayload,
  parseRestorePayload,
  shouldShowReminder,
  isDontAskAgain,
} from '../src/ui-state.mjs';

test('持久化载荷是白名单切片：偏好 + 导航，瞬态状态全部排除', () => {
  const state = initialUiState();
  state.stack.push({ id: 'a', modal: true });
  state.drafts.a = { dontAskAgain: true };
  state.prefs.dontAskAgain = true;
  state.notices.push({ id: 'n1' });
  state.reports.r1 = { reportId: 'r1' };
  state.outbox.push({ reportId: 'r1' });

  const payload = buildRestorePayload(state, { navSnapshot: [{ route: '/' }], savedAt: 42 });
  assert.deepEqual(Object.keys(payload).sort(), ['nav', 'prefs', 'savedAt', 'version']);
  assert.deepEqual(payload.prefs, { dontAskAgain: true });
  assert.deepEqual(payload.nav, [{ route: '/' }]);
});

test('脏数据里混入 stack/dialogOpen/草稿字段时，解析清洗一律丢弃', () => {
  const dirty = JSON.stringify({
    version: 1,
    prefs: { dontAskAgain: true },
    stack: [{ id: 'ghost', modal: true }],
    dialogOpen: true,
    drafts: { ghost: { dontAskAgain: true } },
    notices: [],
  });
  const r = parseRestorePayload(dirty);
  assert.equal(r.ok, true);
  assert.deepEqual(r.payload.prefs, { dontAskAgain: true });
  assert.equal('stack' in r.payload, false);
  assert.equal('dialogOpen' in r.payload, false);
  assert.equal('drafts' in r.payload, false);
});

test('解析失败分类：空值 / 坏 JSON / 错版本 / 非对象', () => {
  assert.equal(parseRestorePayload(null).ok, false);
  assert.equal(parseRestorePayload(undefined).reason, 'empty');
  assert.equal(parseRestorePayload('{not json').reason, 'bad_json');
  assert.equal(parseRestorePayload({ version: 99 }).reason, 'unsupported_version');
  assert.equal(parseRestorePayload([]).reason, 'bad_payload');
  assert.equal(parseRestorePayload('"a string"').reason, 'bad_payload');
});

test('存储往返：显式偏好存活，提醒抑制语义正确', () => {
  const storage = createMemoryStorage();
  const ps = createUiStatePersistence({ storage, now: () => 7 });
  const state = initialUiState();
  state.prefs.dontAskAgain = true;
  const saved = ps.save(state);
  assert.equal(saved.ok, true);

  const loaded = ps.load();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.payload.prefs.dontAskAgain, true);
  assert.equal(isDontAskAgain(loaded.payload.prefs), true);
  assert.equal(shouldShowReminder(loaded.payload.prefs), false);

  assert.equal(isDontAskAgain({}), false);
  assert.equal(shouldShowReminder({}), true);
  assert.equal(shouldShowReminder({ dontAskAgain: false }), true);
});

test('clear 后读取为空', () => {
  const ps = createUiStatePersistence();
  ps.save(initialUiState());
  assert.equal(ps.load().ok, true);
  ps.clear();
  assert.equal(ps.readRaw(), null);
});
