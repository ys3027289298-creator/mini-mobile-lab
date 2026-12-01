
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateTrace, splitTrace, mulberry32 } from '../src/trace.mjs';

test('同 seed 生成完全相同的 trace（确定性）', () => {
  const a = generateTrace({ seed: 7, durationMs: 10_000 });
  const b = generateTrace({ seed: 7, durationMs: 10_000 });
  assert.deepEqual(a, b);
});

test('不同 seed 产生不同 trace', () => {
  const a = generateTrace({ seed: 1 });
  const b = generateTrace({ seed: 2 });
  assert.notDeepEqual(a.calls, b.calls);
});

test('mulberry32 序列可复现', () => {
  const r1 = mulberry32(123);
  const r2 = mulberry32(123);
  const seq1 = Array.from({ length: 10 }, r1);
  const seq2 = Array.from({ length: 10 }, r2);
  assert.deepEqual(seq1, seq2);
  assert.ok(seq1.every((x) => x >= 0 && x < 1));
});

test('不回调调用没有 completion（lossRate 生效）', () => {
  const trace = generateTrace({ seed: 42, durationMs: 180_000 });
  const completedIds = new Set(trace.completions.map((c) => c.id));
  const lost = trace.calls.filter((c) => !completedIds.has(c.id));
  assert.ok(lost.length > 0);
  // 丢失率在画像值附近（整体 1%~3%）
  const rate = lost.length / trace.calls.length;
  assert.ok(rate > 0.005 && rate < 0.05, `rate=${rate}`);
});

test('所有 completion 都能回溯到某个 call', () => {
  const trace = generateTrace({ seed: 42 });
  const callIds = new Set(trace.calls.map((c) => c.id));
  for (const c of trace.completions) assert.ok(callIds.has(c.id));
});

test('完成时刻不早于发起时刻', () => {
  const trace = generateTrace({ seed: 42 });
  const callAt = new Map(trace.calls.map((c) => [c.id, c.at]));
  for (const c of trace.completions) assert.ok(c.at >= callAt.get(c.id));
});

test('长跑方法 pickImage 的完成时刻显著晚于普通方法（独立阈值的依据）', () => {
  const trace = generateTrace({ seed: 42, durationMs: 180_000 });
  const pick = trace.completions.filter((c) => c.method === 'pickImage');
  const fast = trace.completions.filter((c) => c.method === 'getVersion');
  assert.ok(pick.length && fast.length);
  // 用发起->完成的真实间隔比较，而非裸 duration（尾部加成也体现在完成时刻上）
  const callAt = new Map(trace.calls.map((c) => [c.id, c.at]));
  const elapsed = (c) => c.at - callAt.get(c.id);
  const pickMin = Math.min(...pick.map(elapsed));
  const fastMax = Math.max(...fast.map(elapsed));
  // 选图最快一次（~600ms 量级）也比普通方法最慢一次（~几十 ms）高一个数量级
  assert.ok(pickMin > fastMax * 5, `${pickMin} vs ${fastMax}`);
});

test('splitTrace 按比例切分且不丢调用', () => {
  const trace = generateTrace({ seed: 42, durationMs: 100_000 });
  const { train, test, cut } = splitTrace(trace, 0.6);
  assert.equal(cut, 60_000);
  assert.equal(train.calls.length + test.calls.length, trace.calls.length);
  assert.ok(train.calls.every((c) => c.at <= cut));
  assert.ok(test.calls.every((c) => c.at > cut));
});

test('事件按时间有序', () => {
  const trace = generateTrace({ seed: 42 });
  const sorted = trace.calls.every((c, i) => i === 0 || c.at >= trace.calls[i - 1].at);
  assert.ok(sorted);
});
