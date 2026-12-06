
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthGrid, eventsOn, conflicts, isoWeek } from '../src/calendar.mjs';

test('网格长度是七的倍数', () => {
  assert.equal(monthGrid(2026, 1).length % 7, 0);
});
test('一月有三十一天', () => {
  assert.equal(monthGrid(2026, 1).filter((x) => x !== null).length, 31);
});
test('二月二十八天', () => {
  assert.equal(monthGrid(2026, 2).filter((x) => x !== null).length, 28);
});
test('周起始偏移影响补白', () => {
  const a = monthGrid(2026, 3, { weekStart: 0 }).indexOf(1);
  const b = monthGrid(2026, 3, { weekStart: 1 }).indexOf(1);
  assert.notEqual(a, b);
});
test('事件落在当天', () => {
  const e = [{ id: 1, start: Date.UTC(2026, 0, 5, 9), end: Date.UTC(2026, 0, 5, 10) }];
  assert.equal(eventsOn(e, 2026, 1, 5).length, 1);
});
test('跨天事件两天都出现', () => {
  const e = [{ id: 1, start: Date.UTC(2026, 0, 5, 9), end: Date.UTC(2026, 0, 6, 10) }];
  assert.equal(eventsOn(e, 2026, 1, 6).length, 1);
});
test('识别重叠事件', () => {
  const r = conflicts([
    { id: 'a', start: 0, end: 100 },
    { id: 'b', start: 50, end: 150 },
  ]);
  assert.equal(r[1].conflictWith.length, 1);
});
test('不重叠无冲突', () => {
  const r = conflicts([
    { id: 'a', start: 0, end: 50 },
    { id: 'b', start: 100, end: 150 },
  ]);
  assert.equal(r[1].conflictWith.length, 0);
});
test('ISO 周数在合理区间', () => {
  const w = isoWeek(new Date(Date.UTC(2026, 0, 1)));
  assert.ok(w >= 1 && w <= 53);
});
