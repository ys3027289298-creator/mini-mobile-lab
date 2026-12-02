import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attributeEvents, matchInstall, attributeLegacyUniqueKey,
  attributeNaiveLastNoGate, createAttributionStore, ATTRIBUTION_RULES,
} from '../src/engine.mjs';
import { fingerprintKey } from '../src/fingerprint.mjs';
import { replayCheck } from '../src/replay.mjs';

// 固定夹具：同一台「设备」的指纹与时间基准。
const T = 1_700_000_000_000;
const fp = { model: 'iPhone14,5', os: 'ios', osVersion: '17.5', screenWidth: 1170, screenHeight: 2532, ip: '112.97.42.101' };
const KEY = fingerprintKey(fp);
const MIN = 60_000;

function click(id, ts, channel, fpOver = fp) {
  return { id, ts, channel, fp: fpOver };
}
function install(id, ts, fpOver = fp) {
  return { id, ts, population: 'campaign', trueChannel: 'ch-x', fp: fpOver };
}

test('R1+R2 基础匹配：同指纹且间隔在门限内 → 补上渠道', () => {
  const r = matchInstall(install('ins-1', T + 5 * MIN), [click('clk-1', T, 'ch-feed')], { thresholdMs: 30 * MIN });
  assert.equal(r.matched, true);
  assert.equal(r.channel, 'ch-feed');
  assert.equal(r.clickId, 'clk-1');
  assert.equal(r.candidateCount, 1);
});

test('R1 指纹不同即使时间很近也不匹配', () => {
  const otherFp = { ...fp, ip: '112.97.118.9' }; // /24 不同 → 键不同
  const r = matchInstall(install('ins-1', T + MIN, otherFp), [click('clk-1', T, 'ch-feed')], { thresholdMs: 30 * MIN });
  assert.equal(r.matched, false);
  assert.equal(r.reason, 'no_candidate_after_fingerprint_and_time_gate');
});

test('R2 时间门限含边界：gap == threshold 匹配，超 1ms 丢弃', () => {
  const threshold = 10 * MIN;
  const atEdge = matchInstall(install('ins-edge', T + threshold), [click('clk-1', T, 'ch-feed')], { thresholdMs: threshold });
  assert.equal(atEdge.matched, true);
  const over = matchInstall(install('ins-over', T + threshold + 1), [click('clk-1', T, 'ch-feed')], { thresholdMs: threshold });
  assert.equal(over.matched, false);
});

test('R2 超门限的旧候选被丢弃，门限内候选正常命中', () => {
  const events = {
    clicks: [
      click('clk-old', T - 2 * 60 * MIN, 'ch-feed'), // 距安装 62 分钟 > 30
      click('clk-new', T + 28 * MIN, 'ch-search'),    // 距安装 2 分钟
    ],
    installs: [install('ins-1', T + 30 * MIN)],
  };
  const r = attributeEvents(events, { thresholdMs: 30 * MIN }).assignments[0];
  assert.equal(r.matched, true);
  assert.equal(r.channel, 'ch-search');
  assert.equal(r.clickId, 'clk-new');
  assert.equal(r.candidateCount, 1);
});

test('时钟轻微回拨在 skew 容忍内仍可匹配', () => {
  const r = matchInstall(install('ins-1', T - 1000), [click('clk-1', T, 'ch-feed')], { thresholdMs: 30 * MIN, clockSkewMs: 5000 });
  assert.equal(r.matched, true);
  const r2 = matchInstall(install('ins-2', T - 9000), [click('clk-1', T, 'ch-feed')], { thresholdMs: 30 * MIN, clockSkewMs: 5000 });
  assert.equal(r2.matched, false);
});

test('R3 反例：两个不同渠道候选都过门限 → 最后一次点击归因', () => {
  const events = {
    clicks: [
      click('clk-a', T, 'ch-feed'),
      click('clk-b', T + 6 * MIN, 'ch-search'),
    ],
    installs: [install('ins-1', T + 10 * MIN)], // 距 a 10min、距 b 4min，都 ≤30
  };
  const r = attributeEvents(events, { thresholdMs: 30 * MIN }).assignments[0];
  assert.equal(r.channel, 'ch-search');
  assert.equal(r.clickId, 'clk-b');
  assert.equal(r.candidateCount, 2);
  assert.equal(r.runnerUp.channel, 'ch-feed');
  assert.equal(r.reason, 'last_click_among_multiple_candidates');
});

test('R3 同时间戳用 clickId 字典序稳定破并列', () => {
  const events = {
    clicks: [
      click('clk-z', T, 'ch-feed'),
      click('clk-a', T, 'ch-search'),
    ],
    installs: [install('ins-1', T + MIN)],
  };
  const r = attributeEvents(events, { thresholdMs: 30 * MIN }).assignments[0];
  assert.equal(r.clickId, 'clk-a');
  assert.equal(r.channel, 'ch-search');
});

test('R4 无候选返回 unmatched 且 channel 为 null，绝不猜渠道', () => {
  const r = attributeEvents({ clicks: [click('clk-1', T, 'ch-feed')], installs: [install('ins-1', T + 999 * MIN)] }, { thresholdMs: 30 * MIN });
  assert.equal(r.assignments[0].matched, false);
  assert.equal(r.assignments[0].channel, null);
  assert.equal(r.assignments[0].clickId, null);
});

test('结果与事件输入顺序无关：打乱点击和安装后归因逐字段相同', () => {
  const events = {
    clicks: [
      click('clk-1', T, 'ch-feed'),
      click('clk-2', T + 5 * MIN, 'ch-search'),
      click('clk-3', T + 20 * MIN, 'ch-video'),
    ],
    installs: [
      install('ins-1', T + 30 * MIN),
      install('ins-2', T + 25 * MIN),
    ],
  };
  const opts = { thresholdMs: 30 * MIN };
  const a = attributeEvents(events, opts);
  const shuffled = {
    clicks: [events.clicks[2], events.clicks[0], events.clicks[1]],
    installs: [events.installs[1], events.installs[0]],
  };
  const b = attributeEvents(shuffled, opts);
  const byIdA = new Map(a.assignments.map((x) => [x.installId, x]));
  for (const x of b.assignments) {
    assert.deepEqual(x, byIdA.get(x.installId));
  }
  // 安装顺序按 (ts,id) 排序输出
  assert.deepEqual(a.installOrder, ['ins-2', 'ins-1']);
});

test('每个安装恰好一条归因', () => {
  const out = attributeEvents({ clicks: [click('c1', T, 'ch-feed')], installs: [install('i1', T + MIN), install('i2', T + 2 * MIN)] }, { thresholdMs: 30 * MIN });
  assert.equal(out.assignments.length, 2);
  assert.deepEqual(out.assignments.map((a) => a.installId), ['i1', 'i2']);
  assert.equal(ATTRIBUTION_RULES.multiClick, 'last_click_wins');
});

test('旧版唯一候选基线：键上一条点击才归因，多条判歧义', () => {
  const single = attributeLegacyUniqueKey({
    clicks: [click('clk-1', T, 'ch-feed')],
    installs: [install('ins-1', T + MIN)],
  });
  assert.equal(single.assignments[0].matched, true);
  assert.equal(single.assignments[0].channel, 'ch-feed');

  const ambiguous = attributeLegacyUniqueKey({
    clicks: [click('clk-1', T, 'ch-feed'), click('clk-2', T + MIN, 'ch-search')],
    installs: [install('ins-1', T + 2 * MIN)],
  });
  assert.equal(ambiguous.assignments[0].matched, false);
  assert.equal(ambiguous.assignments[0].candidateCount, 2);
  assert.match(ambiguous.assignments[0].reason, /ambiguous/);
});

test('朴素最近无门限基线：无视阈值取最近点击（对照用）', () => {
  const r = attributeNaiveLastNoGate({
    clicks: [click('clk-old', T - 10 * 24 * 60 * MIN, 'ch-feed'), click('clk-new', T, 'ch-search')],
    installs: [install('ins-1', T + MIN)],
  });
  assert.equal(r.assignments[0].clickId, 'clk-new');
  assert.equal(r.assignments[0].channel, 'ch-search');
});

test('事件存储：按 id 幂等入账，重复批次不重复，attributeAll 与纯函数一致', () => {
  const store = createAttributionStore({ thresholdMs: 30 * MIN });
  const batch = { clicks: [click('clk-1', T, 'ch-feed'), click('clk-2', T + 4 * MIN, 'ch-search')], installs: [install('ins-1', T + 10 * MIN)] };
  const r1 = store.ingestBatch(batch);
  assert.deepEqual([r1.duplicatedClicks, r1.duplicatedInstalls], [0, 0]);
  const r2 = store.ingestBatch(batch);
  assert.deepEqual([r2.duplicatedClicks, r2.duplicatedInstalls], [2, 1]);
  assert.equal(store.counts().clicks, 2);
  assert.equal(store.counts().installs, 1);
  const fromStore = store.attributeAll();
  const pure = attributeEvents(batch, { thresholdMs: 30 * MIN });
  assert.deepEqual(fromStore.assignments, pure.assignments);
  assert.equal(fromStore.assignments[0].channel, 'ch-search');
  assert.equal(store.ingestClick(click('clk-1', T, 'ch-feed')).duplicate, true);
});

test('重放两次归因结果哈希一致（同批事件）', () => {
  const events = {
    clicks: [click('clk-1', T, 'ch-feed'), click('clk-2', T + 4 * MIN, 'ch-search')],
    installs: [install('ins-1', T + 10 * MIN)],
  };
  const rc = replayCheck(events, (ev) => attributeEvents(ev, { thresholdMs: 30 * MIN }), { runs: 2 });
  assert.equal(rc.identical, true);
  assert.equal(rc.fingerprints[0], rc.fingerprints[1]);
  assert.match(rc.canonicalSha256, /^[0-9a-f]{64}$/);
});

test('点击缺少 id 时存储抛错（契约明确）', () => {
  const store = createAttributionStore();
  assert.throws(() => store.ingestClick({ ts: 1, channel: 'c', fp }), /click.id is required/);
});
