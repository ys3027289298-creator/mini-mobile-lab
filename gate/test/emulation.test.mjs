import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCard, readerMatch, canWriteSector, writeSector,
  planRoute, applyPlan,
} from '../src/emulation.mjs';

function cardWith(extra = {}) {
  return createCard({
    id: 'c1',
    sectors: [{ id: 'a5', data: 'sys-default', origin: 'system' }],
    ...extra,
  });
}

test('系统生成的扇区数据不一定是门禁要的', () => {
  const c = cardWith();
  const m = readerMatch(c, { sector: 'a5', expected: 'gate-1' });
  assert.equal(m.match, false);
  assert.equal(m.reason, 'system_generated_mismatch');
});
test('扇区数据正好等于门禁要求时直接匹配', () => {
  const c = cardWith({ sectors: [{ id: 'a5', data: 'gate-1', origin: 'user' }] });
  assert.equal(readerMatch(c, { sector: 'a5', expected: 'gate-1' }).match, true);
});
test('扇区不存在', () => {
  assert.equal(readerMatch(cardWith(), { sector: 'b1', expected: 'x' }).reason, 'sector_missing');
});
test('无卡', () => {
  assert.equal(readerMatch(null, { sector: 'a5', expected: 'x' }).reason, 'no_card');
});
test('无安全元件权限不能写指定扇区', () => {
  assert.equal(canWriteSector({ card: cardWith(), sector: 'a5', seAuthorized: false }).reason, 'se_unauthorized');
});
test('有权限且扇区可写 → 可写', () => {
  assert.equal(canWriteSector({ card: cardWith(), sector: 'a5', seAuthorized: true }).ok, true);
});
test('显式只读扇区即使有权限也不能写', () => {
  const c = createCard({ id: 'c', sectors: [{ id: 'a5', data: 'x', writable: false }] });
  assert.equal(canWriteSector({ card: c, sector: 'a5', seAuthorized: true }).reason, 'sector_readonly');
});
test('写入指定数据后读卡器匹配', () => {
  const c = cardWith();
  const w = writeSector({ card: c, sector: 'a5', data: 'gate-1', seAuthorized: true });
  assert.equal(w.ok, true);
  assert.equal(readerMatch(c, { sector: 'a5', expected: 'gate-1' }).match, true);
});
test('重复写同一份数据得到同一个令牌（幂等）', () => {
  const c = cardWith();
  const w1 = writeSector({ card: c, sector: 'a5', data: 'gate-1', seAuthorized: true });
  const c2 = cardWith();
  const w2 = writeSector({ card: c2, sector: 'a5', data: 'gate-1', seAuthorized: true });
  assert.equal(w1.token, w2.token);
});
test('写入失败不改数据', () => {
  const c = cardWith();
  const w = writeSector({ card: c, sector: 'a5', data: 'gate-1', seAuthorized: false });
  assert.equal(w.ok, false);
  assert.equal(c.get('a5').data, 'sys-default');
});
test('降级分界：不能写入指定扇区 → 二维码', () => {
  const plan = planRoute({ card: cardWith(), sector: 'a5', expected: 'gate-1', seAuthorized: false });
  assert.equal(plan.route, 'qr');
  assert.equal(plan.reason, 'se_unauthorized');
});
test('能写入指定扇区 → 卡模拟', () => {
  const plan = planRoute({ card: cardWith(), sector: 'a5', expected: 'gate-1', seAuthorized: true });
  assert.equal(plan.route, 'card');
  assert.equal(plan.write, true);
});
test('扇区已是门禁数据 → 卡模拟且无需写', () => {
  const c = createCard({ id: 'c', sectors: [{ id: 'a5', data: 'gate-1' }] });
  const plan = planRoute({ card: c, sector: 'a5', expected: 'gate-1' });
  assert.equal(plan.route, 'card');
  assert.equal(plan.write, false);
});
test('applyPlan 只对需要写的规划产生副作用', () => {
  const c = cardWith();
  const r = applyPlan({ card: c, sector: 'a5', expected: 'gate-1', seAuthorized: true });
  assert.equal(r.written, true);
  assert.equal(c.get('a5').data, 'gate-1');
});
test('卡指纹对同一张卡稳定、对不同卡不同', () => {
  const a = cardWith();
  const b = cardWith();
  assert.equal(a.fingerprint(), b.fingerprint());
  const d = createCard({ id: 'c2', sectors: [{ id: 'a5', data: 'sys-default', origin: 'system' }] });
  assert.notEqual(a.fingerprint(), d.fingerprint());
});
