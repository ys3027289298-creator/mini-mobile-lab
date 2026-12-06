import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VENDOR_POLICIES, vendorPolicy, systemState, availability,
  shouldGuide, whitelistSteps, notifyPolicy,
} from '../src/policy.mjs';

test('每个厂商都有独立的省电策略', () => {
  for (const [k, p] of Object.entries(VENDOR_POLICIES)) {
    assert.ok(p.freezeAfterOffMs > 0, k);
    assert.ok(p.steps.length > 0, k);
  }
});
test('未知厂商回落到原生策略', () => {
  assert.equal(vendorPolicy('foo').label, VENDOR_POLICIES.stock.label);
});
test('亮屏时活跃', () => {
  assert.equal(systemState({ screen: 'on' }).state, 'active');
});
test('息屏后未白名单且无前台服务 → 不活跃', () => {
  assert.equal(systemState({ screen: 'off', offForMs: 1000 }).state, 'inactive');
});
test('进白名单后息屏也活跃', () => {
  assert.equal(systemState({ screen: 'off', offForMs: 60000, whitelisted: true }).state, 'active');
});
test('前台服务在宽限内保持活跃', () => {
  const p = vendorPolicy('xiaomi');
  assert.equal(systemState({ vendor: 'xiaomi', screen: 'off', foregroundService: true, offForMs: p.freezeAfterOffMs - 1 }).state, 'active');
});
test('超出宽限后被冻结', () => {
  const p = vendorPolicy('huawei');
  assert.equal(systemState({ vendor: 'huawei', screen: 'off', foregroundService: true, offForMs: p.freezeAfterOffMs + 1 }).state, 'inactive');
});
test('厂商不认可前台服务时直接不活跃', () => {
  // xiaomi/huawei 等厂商若未进白名单且息屏过宽限，前台服务也撑不住
  const r = availability({ vendor: 'xiaomi', screen: 'off', offForMs: 10 * 60 * 1000, foregroundService: true, seAuthorized: true });
  assert.equal(r.usable, false);
  assert.equal(r.reason, 'frozen_after_grace');
});
test('可用 = 活跃 且 安全元件已授权', () => {
  assert.equal(availability({ screen: 'on', seAuthorized: true }).usable, true);
  assert.equal(availability({ screen: 'on', seAuthorized: false }).usable, false);
  assert.equal(availability({ screen: 'off', offForMs: 999999, seAuthorized: true }).usable, false);
});
test('未授权时原因优先报 se_unauthorized', () => {
  assert.equal(availability({ screen: 'off', offForMs: 999999, seAuthorized: false }).reason, 'se_unauthorized');
});
test('白名单引导只在首次开启时出现', () => {
  assert.equal(shouldGuide({ firstEnable: true }).show, true);
  assert.equal(shouldGuide({ trigger: 'enable' }).show, true);
  assert.equal(shouldGuide({ trigger: 'open' }).show, false);
});
test('刷卡失败时绝不弹引导', () => {
  // 已经到门口，这时候再给步骤来不及
  assert.equal(shouldGuide({ firstEnable: true, swipeFailure: true }).show, false);
  assert.equal(shouldGuide({ firstEnable: true, swipeFailure: true }).reason, 'at_gate_too_late');
});
test('机型步骤按厂商定制、不回落成通用文案', () => {
  const xm = whitelistSteps('xiaomi');
  const hw = whitelistSteps('huawei');
  assert.equal(xm.vendor, 'xiaomi');
  assert.notDeepEqual(xm.steps, hw.steps);
  assert.ok(xm.steps[0].includes('小米') === false); // 步骤本身是操作路径
});
test('未知厂商步骤明确标记为 stock', () => {
  assert.equal(whitelistSteps('nokia').vendor, 'stock');
});
test('前台服务建议：认可 FGS 的机型建议常驻通知', () => {
  const p = notifyPolicy({ vendor: 'samsung' });
  assert.equal(p.mode, 'persistent_notification');
});
test('前台服务不被认可时不给常驻通知方案', () => {
  const p = notifyPolicy({ vendor: 'xiaomi', fgsHolds: false });
  assert.equal(p.mode, 'none');
});
