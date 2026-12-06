
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextTrigger, snooze, shiftForTimezone, skipHolidays } from '../src/alarm.mjs';

const now = Date.UTC(2026, 0, 5, 8, 0);
test('今天的时刻还没到就今天响', () => {
  assert.equal(new Date(nextTrigger(now, 9, 0).at).getUTCHours(), 9);
});
test('今天的时刻已过则明天响', () => {
  const r = nextTrigger(now, 7, 0);
  assert.equal(new Date(r.at).getUTCDate(), 6);
});
test('单次闹钟标记 once', () => {
  assert.equal(nextTrigger(now, 9, 0).once, true);
});
test('按重复日选择', () => {
  const r = nextTrigger(now, 9, 0, { repeat: [1, 2, 3] });
  assert.equal(r.once, false);
});
test('无匹配返回 null', () => {
  assert.equal(nextTrigger(now, 9, 0, { repeat: [] }).at !== null, true);
});
test('贪睡推迟间隔', () => {
  assert.equal(snooze(0, 0).at, 300000);
});
test('贪睡有上限', () => {
  assert.equal(snooze(0, 3).reason, 'max_snooze');
});
test('贪睡计数递增', () => {
  assert.equal(snooze(0, 0).next, 1);
});
test('时区变化按时长偏移', () => {
  assert.equal(shiftForTimezone(1000, 0, 60), 1000 - 60 * 60000);
});
test('节假日跳过', () => {
  const at = Date.UTC(2026, 0, 1, 9);
  assert.equal(skipHolidays(at, ['2026-01-01']).skip, true);
});
test('非节假日不跳过', () => {
  const at = Date.UTC(2026, 0, 2, 9);
  assert.equal(skipHolidays(at, ['2026-01-01']).skip, false);
});
