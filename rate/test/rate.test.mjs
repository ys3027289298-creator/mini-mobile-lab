
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldAsk, route, budget, goodMoment } from '../src/rate.mjs';

const DAY = 86400000;
test('新用户不打扰', () => {
  assert.equal(shouldAsk({ launches: 1, daysSinceInstall: 1, now: 1e12 }).reason, 'too_new');
});
test('刚装不打扰', () => {
  assert.equal(shouldAsk({ launches: 10, daysSinceInstall: 1, now: 1e12 }).reason, 'too_early');
});
test('冷却期内不打扰', () => {
  const r = shouldAsk({ launches: 10, daysSinceInstall: 10, now: 10 * DAY, promptedAt: 9 * DAY });
  assert.equal(r.reason, 'cooldown');
});
test('刚失败不打扰', () => {
  assert.equal(shouldAsk({ launches: 10, daysSinceInstall: 10, now: 1e12, negativeEvent: true }).reason, 'just_failed');
});
test('条件满足可以问', () => {
  assert.equal(shouldAsk({ launches: 10, daysSinceInstall: 10, now: 1e12 }).ask, true);
});
test('满意去商店', () => {
  assert.equal(route(true).to, 'store');
});
test('不满意去反馈', () => {
  assert.equal(route(false).to, 'feedback');
});
test('未表态不跳转', () => {
  assert.equal(route(null).to, 'none');
});
test('生命周期未满可问', () => {
  assert.equal(budget([]).ok, true);
});
test('达到上限不可问', () => {
  assert.equal(budget([1, 2]).reason, 'lifetime');
});
test('剩余次数', () => {
  assert.equal(budget([1]).remaining, 1);
});
test('完成任务是好时机', () => {
  assert.equal(goodMoment('task_completed'), true);
});
test('启动首屏不是好时机', () => {
  assert.equal(goodMoment('app_launch'), false);
});
