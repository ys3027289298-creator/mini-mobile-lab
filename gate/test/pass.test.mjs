import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCard } from '../src/emulation.mjs';
import {
  evaluatePass, passKey, chooseRoute, passageSpeed, deviceCoverage,
  hybridSpeed, cardUsable,
} from '../src/pass.mjs';

function card() {
  return createCard({ id: 'c', sectors: [{ id: 'a5', data: 'sys-default', origin: 'system' }], systemSectors: [{ id: 'a5', data: 'sys-default' }] });
}

test('活跃 + 可写 + 授权 → 卡模拟', () => {
  const r = evaluatePass({ active: true, seAuthorized: true, card: card(), sector: 'a5', expected: 'g' });
  assert.equal(r.route, 'card');
  assert.equal(r.ok, true);
});
test('无安全元件权限 → 降级二维码', () => {
  const r = evaluatePass({ active: true, seAuthorized: false, card: card(), sector: 'a5', expected: 'g' });
  assert.equal(r.route, 'qr');
  assert.equal(r.reason, 'se_unauthorized');
});
test('不活跃 → 降级二维码且要拉亮度', () => {
  const r = evaluatePass({ active: false, seAuthorized: true, card: card(), sector: 'a5', expected: 'g' });
  assert.equal(r.route, 'qr');
  assert.equal(r.needsBrightness, true);
});
test('扇区已匹配且活跃 → 卡模拟，无需写', () => {
  const c = createCard({ id: 'c', sectors: [{ id: 'a5', data: 'g' }] });
  const r = evaluatePass({ active: true, seAuthorized: true, card: c, sector: 'a5', expected: 'g' });
  assert.equal(r.route, 'card');
  assert.equal(r.reason, 'card_ready');
});
test('同一张卡刷两次给同样结果', () => {
  const c = card();
  const a = evaluatePass({ active: true, seAuthorized: true, card: c, sector: 'a5', expected: 'g' });
  const b = evaluatePass({ active: true, seAuthorized: true, card: c, sector: 'a5', expected: 'g' });
  assert.equal(passKey({ active: true, seAuthorized: true, card: c, sector: 'a5', expected: 'g' }),
    passKey({ active: true, seAuthorized: true, card: c, sector: 'a5', expected: 'g' }));
  assert.deepEqual(a, b);
});
test('卡模拟单次通行比二维码快', () => {
  assert.ok(passageSpeed('card').ms < passageSpeed('qr').ms);
});
test('二维码首次通行计入准备成本', () => {
  assert.equal(passageSpeed('qr').ms, 1800 + 2400);
});
test('cardUsable 需要同时满足活跃与授权', () => {
  assert.equal(cardUsable({ active: true, seAuthorized: true }), true);
  assert.equal(cardUsable({ active: true, seAuthorized: false }), false);
  assert.equal(cardUsable({ active: false, seAuthorized: true }), false);
});
test('卡模拟覆盖受活跃与授权限制', () => {
  const devs = [
    { active: true, seAuthorized: true },
    { active: true, seAuthorized: false },
    { active: false, seAuthorized: true },
  ];
  const c = deviceCoverage('card', devs);
  assert.equal(c.covered, 1);
  assert.equal(c.rate, 1 / 3);
});
test('二维码覆盖全部能亮屏的设备', () => {
  const devs = [{ active: false, seAuthorized: false }, { active: true, seAuthorized: true }];
  assert.equal(deviceCoverage('qr', devs).rate, 1);
});
test('组合路径速度介于卡与二维码之间', () => {
  const devs = [
    { active: true, seAuthorized: true },
    { active: false, seAuthorized: false },
  ];
  const h = hybridSpeed(devs);
  assert.ok(h.ms > passageSpeed('card').ms);
  assert.ok(h.ms < passageSpeed('qr').ms);
  assert.equal(h.cardShare, 0.5);
});
test('覆盖不足下限时卡模拟被淘汰', () => {
  const devs = [
    { active: true, seAuthorized: true },
    { active: false, seAuthorized: false },
    { active: false, seAuthorized: true },
    { active: true, seAuthorized: false },
  ];
  const r = chooseRoute(devs);
  assert.notEqual(r.chosen, 'card');
});
test('全机型都可卡模拟时选卡（覆盖速度都优）', () => {
  const devs = Array.from({ length: 10 }, () => ({ active: true, seAuthorized: true }));
  assert.equal(chooseRoute(devs).chosen, 'card');
});
test('对照表里三项指标都在 [0,1]', () => {
  const r = chooseRoute([{ active: true, seAuthorized: true }]);
  for (const row of r.rows) {
    assert.ok(row.coverage >= 0 && row.coverage <= 1, row.route);
    assert.ok(row.ms > 0, row.route);
  }
});
