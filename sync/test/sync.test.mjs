
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  requestQuota,
  planChunks,
  onTrigger,
  createTransfer,
  pickStrategy,
  evaluate,
  replay,
} from '../src/sync.mjs';

test('额度要显式申请，批复不超过厂商上限', () => {
  assert.equal(requestQuota({ maxGrantMs: 10000 }, 60000).grantedMs, 10000);
});
test('批复为零即拒绝', () => {
  assert.equal(requestQuota({ maxGrantMs: 0 }, 5000).denied, true);
});
test('额度要用满：数据够时排满额度', () => {
  const p = planChunks({ pendingBytes: 10000, chunkBytes: 1000, quotaMs: 3000, msPerChunk: 1000 });
  assert.equal(p.chunks, 3);
  assert.equal(p.usedMs, 3000);
});
test('额度用满：数据不够时只排需要的', () => {
  const p = planChunks({ pendingBytes: 1500, chunkBytes: 1000, quotaMs: 9000, msPerChunk: 1000 });
  assert.equal(p.chunks, 2);
  assert.equal(p.leftBytes, 0);
});
test('定时器触发占额度', () => {
  assert.equal(onTrigger('timer').costQuota, true);
});
test('广播唤醒免费，不占额度', () => {
  assert.deepEqual(onTrigger('broadcast'), { sync: true, costQuota: false });
});
test('未知时机不同步', () => {
  assert.equal(onTrigger('shake').sync, false);
});
test('续传位置由已确认字节数定出', () => {
  const t = createTransfer({ totalBytes: 3000, chunkBytes: 1000 });
  t.begin();
  t.ack(1000);
  assert.equal(t.begin().offset, 1000);
});
test('掐断后不重传已确认部分', () => {
  const t = createTransfer({ totalBytes: 3000, chunkBytes: 1000 });
  t.begin();
  t.ack(1000);
  t.begin();
  assert.equal(t.abort().resumeAt, 1000);
  assert.equal(t.begin().offset, 1000);
});
test('部分确认按确认字节续', () => {
  const t = createTransfer({ totalBytes: 3000, chunkBytes: 1000 });
  t.begin();
  t.ack(400);
  t.abort();
  assert.equal(t.begin().offset, 400);
});
test('传完标记完成', () => {
  const t = createTransfer({ totalBytes: 1500, chunkBytes: 1000 });
  t.begin(); t.ack(1000);
  t.begin(); t.ack(500);
  assert.equal(t.done, true);
});
test('策略按及时性与耗电挑一条', () => {
  const r = pickStrategy([
    { name: 'poll', timeliness: 0.9, power: 0.5 },
    { name: 'push', timeliness: 0.8, power: 0.1 },
  ]);
  assert.equal(r.pick, 'push');
});
test('策略同分按名字序，结果稳定', () => {
  const r = pickStrategy([
    { name: 'push', timeliness: 0.5, power: 0.2 },
    { name: 'poll', timeliness: 0.5, power: 0.2 },
  ]);
  assert.equal(r.pick, 'poll');
});
test('三项误差都不超过两成才通过', () => {
  const r = evaluate(
    { quotaMs: 9500, coverage: 2, resumeAt: 1050 },
    { quotaMs: 10000, coverage: 2, resumeAt: 1000 },
  );
  assert.equal(r.pass, true);
});
test('任何一项超两成即不通过', () => {
  const r = evaluate(
    { quotaMs: 7000, coverage: 2, resumeAt: 1000 },
    { quotaMs: 10000, coverage: 2, resumeAt: 1000 },
  );
  assert.equal(r.pass, false);
  assert.ok(r.errors.quotaMs > 0.2);
});
test('额度用完广播兜底仍能同步', () => {
  const r = replay({
    pendingBytes: 3000,
    chunkBytes: 1000,
    msPerChunk: 1000,
    events: [
      { type: 'grant', requestedMs: 1000 },
      { type: 'trigger', kind: 'timer' },
      { type: 'trigger', kind: 'broadcast' },
    ],
  }, { maxGrantMs: 1000 });
  assert.equal(r.done, true);
  assert.equal(r.quotaLeftMs, 0);
});
test('掐断后下一段从断点续传', () => {
  const r = replay({
    pendingBytes: 2000,
    chunkBytes: 1000,
    msPerChunk: 1000,
    events: [
      { type: 'grant', requestedMs: 2000 },
      { type: 'trigger', kind: 'timer', cut: true },
      { type: 'trigger', kind: 'timer' },
    ],
  });
  assert.equal(r.syncedBytes, 2000);
});
test('同一段后台时间重放两次结果一致', () => {
  const period = {
    pendingBytes: 5000,
    chunkBytes: 1000,
    msPerChunk: 1000,
    events: [
      { type: 'grant', requestedMs: 2500 },
      { type: 'trigger', kind: 'timer', cut: true },
      { type: 'trigger', kind: 'broadcast' },
      { type: 'trigger', kind: 'timer' },
    ],
  };
  assert.deepEqual(replay(period), replay(period));
});
