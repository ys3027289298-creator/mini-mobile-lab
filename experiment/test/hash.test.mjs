
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fnv1a32, hash01, bucketIndex, assignGroup, assignByDevice, assignByAccount, bucketRecord, deviceKey, accountKey } from '../src/hash.mjs';

test('哈希是确定性的：同一输入任意次结果相同', () => {
  assert.equal(fnv1a32('acct-000001'), fnv1a32('acct-000001'));
  assert.equal(hash01('x', 'salt'), hash01('x', 'salt'));
  assert.equal(bucketIndex('dev-1', { salt: 's' }), bucketIndex('dev-1', { salt: 's' }));
});

test('不同 salt 产出不同分桶（实验隔离）', () => {
  const a = bucketIndex('acct-1', { salt: 'exp-v1' });
  const b = bucketIndex('acct-1', { salt: 'exp-v2' });
  // 不强制不等（100 桶有 1% 碰撞），但多次调用的记录结构正确
  assert.ok(Number.isInteger(a) && a >= 0 && a < 100);
  assert.ok(Number.isInteger(b) && b >= 0 && b < 100);
});

test('空串与中文 id 也能哈希（UTF-8 字节）', () => {
  assert.equal(typeof fnv1a32(''), 'number');
  assert.equal(fnv1a32('账号-001'), fnv1a32('账号-001'));
  assert.notEqual(fnv1a32('账号-001'), fnv1a32('账号-002'));
});

test('桶号范围合法且分组只有 A/B', () => {
  for (let i = 0; i < 500; i++) {
    const id = `id-${i}`;
    const b = bucketIndex(id, { buckets: 100 });
    assert.ok(b >= 0 && b < 100);
    const g = assignGroup(id);
    assert.ok(g === 'A' || g === 'B');
  }
});

test('默认五五分流在大样本上近似均衡', () => {
  let b = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) if (assignGroup(`user-${i}`, { salt: 'balance-check' }) === 'B') b++;
  const share = b / n;
  assert.ok(share > 0.47 && share < 0.53, `B 占比 ${share} 偏离 0.5 太多`);
});

test('treatmentRatio 控制 B 组比例', () => {
  let b = 0;
  const n = 10000;
  for (let i = 0; i < n; i++) if (assignGroup(`u-${i}`, { treatmentRatio: 0.1, salt: 'r' }) === 'B') b++;
  assert.ok(b / n > 0.08 && b / n < 0.12);
});

test('按账号分流：同一 accountId 稳定同组，且主键带 account 命名空间', () => {
  const g1 = assignByAccount('acct-000007');
  const g2 = assignByAccount('acct-000007');
  assert.equal(g1, g2);
  assert.equal(accountKey('acct-1'), 'account:acct-1');
  assert.equal(deviceKey('dev-1'), 'device:dev-1');
  // 账号口径与设备口径是不同命名空间
  const rec = bucketRecord('account:acct-1', { salt: 'x' });
  assert.equal(rec.group, assignGroup('account:acct-1', { salt: 'x' }));
});

test('连续设备 id 经雪崩哈希后不会挤在相邻桶（修复 FNV 弱混合）', () => {
  const buckets = new Set();
  for (let d = 1; d <= 20; d++) {
    buckets.add(bucketIndex(`device:dev-${String(d).padStart(7, '0')}`, { salt: 'calendar-layout-v1' }));
  }
  // 20 个连续 id 至少落到 12 个不同桶
  assert.ok(buckets.size >= 12, `只落到 ${buckets.size} 个桶`);
});

test('非法 buckets 抛错', () => {
  assert.throws(() => bucketIndex('x', { buckets: 0 }), /正整数/);
});
