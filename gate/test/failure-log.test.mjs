import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFailureLog } from '../src/failure-log.mjs';

test('刷失败时本地先记一条', () => {
  const log = createFailureLog({ now: () => 1000 });
  const r = log.record({ reason: 'frozen_after_grace', route: 'card' });
  assert.equal(r.ok, true);
  assert.equal(log.size(), 1);
});
test('日志带手机型号与系统版本', () => {
  const log = createFailureLog({ model: '2304FPN6DG', osVersion: 'android/14.0' });
  log.record({ reason: 'se_unauthorized' });
  const e = log.peek().payload;
  assert.equal(e.model, '2304FPN6DG');
  assert.equal(e.osVersion, 'android/14.0');
});
test('同一事件重复记录不重复入队', () => {
  const log = createFailureLog({ now: () => 1000 });
  const f = { reason: 'frozen_after_grace', route: 'card' };
  log.record(f);
  const again = log.record(f);
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'duplicate');
});
test('离线时不上报', async () => {
  const log = createFailureLog({ now: () => 1000 });
  log.record({ reason: 'x' });
  log.reportNet(false);
  log.reportNet(false);
  log.reportNet(false);
  assert.equal(log.sync(), false);
  const r = await log.flush(async () => {});
  assert.equal(r.sent, 0);
});
test('网络恢复后批量上报', async () => {
  const log = createFailureLog({ now: () => 0, batchSize: 5 });
  for (let i = 0; i < 12; i += 1) log.record({ reason: `r${i}` });
  log.reportNet(true);
  log.reportNet(true);
  const batches = [];
  const r = await log.flush(async (items) => { batches.push(items.length); });
  assert.equal(r.sent, 12);
  assert.equal(r.batches, 3); // 5 + 5 + 2
  assert.deepEqual(batches, [5, 5, 2]);
  assert.equal(log.size(), 0);
});
test('某批上报失败时留队', async () => {
  const log = createFailureLog({ now: () => 0, batchSize: 5 });
  for (let i = 0; i < 8; i += 1) log.record({ reason: `r${i}` });
  log.reportNet(true);
  log.reportNet(true);
  let n = 0;
  const r = await log.flush(async () => { n += 1; if (n === 2) throw new Error('net'); });
  assert.equal(r.sent, 5);
  assert.equal(log.size(), 3);
});
test('设备信息只读快照', () => {
  const log = createFailureLog({ model: 'M', osVersion: 'O' });
  assert.deepEqual(log.device, { model: 'M', osVersion: 'O', vendor: 'stock' });
});
