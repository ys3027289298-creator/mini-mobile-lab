
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RESTORE_LATENCY,
  survivalOf,
  latencyOf,
  evaluateRestoreModes,
  writePolicy,
  snapshotToBytes,
} from '../src/storage-modes.mjs';

test('内存快，本地慢', () => {
  const m = latencyOf('memory', 100);
  const l = latencyOf('local', 100);
  assert.ok(m.writeMs < l.writeMs);
  assert.ok(m.readMs < l.readMs);
});

test('存活范围：内存进程被杀就丢，本地跨进程', () => {
  assert.equal(survivalOf('memory', { killRate: 0 }), 1);
  assert.equal(survivalOf('memory', { killRate: 0.3 }), 0.7);
  assert.equal(survivalOf('local', { killRate: 0.3 }), 1);
});

test('状态变大后恢复耗时增加', () => {
  const small = latencyOf('local', 64);
  const large = latencyOf('local', 1_000_000);
  assert.ok(large.readMs > small.readMs);
});

test('按存活范围与恢复速度两项排序：有被杀风险时选本地', () => {
  const r = evaluateRestoreModes({ stateBytes: 67, killRate: 0.1 });
  assert.equal(r.chosen, 'local');
  assert.deepEqual(r.ranked.map((x) => x.mode), ['local', 'memory']);
  assert.ok(r.ranked[0].survival > r.ranked[1].survival);
});

test('没有进程被杀风险时按恢复速度选内存', () => {
  const r = evaluateRestoreModes({ stateBytes: 67, killRate: 0 });
  assert.equal(r.chosen, 'memory');
});

test('排序稳定：同样输入两次结果一致', () => {
  const a = evaluateRestoreModes({ stateBytes: 200, killRate: 0.05 });
  const b = evaluateRestoreModes({ stateBytes: 200, killRate: 0.05 });
  assert.deepEqual(a, b);
});

test('写回策略：内存每帧可写，本地要异步', () => {
  assert.equal(writePolicy('memory').asyncWrite, false);
  assert.equal(writePolicy('local').asyncWrite, true);
  assert.equal(writePolicy('local', { scrollPerFrame: 5 }).throttleMs, 16);
  assert.equal(writePolicy('local', { scrollPerFrame: 1 }).everyFrame, true);
});

test('未知模式不可用', () => {
  const r = latencyOf('nope', 10);
  assert.equal(r.writeMs, Infinity);
});

test('快照字节数由实际内容决定', () => {
  const a = snapshotToBytes({ filters: { a: 1 }, scrollTop: 1, loadedPages: 1 });
  const b = snapshotToBytes({ filters: { a: 1, b: 2 }, scrollTop: 1, loadedPages: 1 });
  assert.ok(b > a);
});
