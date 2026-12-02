import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShare } from '../src/share.mjs';
import {
  canCarry,
  contentTypeOf,
  degradeFor,
  filterTargets,
  visibleChannelCount,
  timeoutFor,
  comparePresentation,
  DEFAULT_TIMEOUT,
} from '../src/channel.mjs';
import { run as runCalibration } from '../bench/calibrate-share.mjs';

const targets = [
  { id: 'chat', installed: true, supportsImage: true, supportsText: true },
  { id: 'sms', installed: true, supportsImage: false, supportsText: true },
  { id: 'copy', installed: true, supportsImage: false, supportsText: true },
  { id: 'weibo', installed: false, supportsImage: true, supportsText: true },
];

// ---- 原有行为（回归） ----

test('纯文本可有全部目标（旧接口行为不变）', () => {
  const r = createShare().targetsFor({ hasImage: false }, targets);
  assert.equal(r.length, 4);
});
test('带图片只剩支持图片的（旧接口行为不变）', () => {
  const r = createShare().targetsFor({ hasImage: true }, targets);
  assert.deepEqual(r.map((t) => t.id), ['chat', 'weibo']);
});
test('内容为空被拒', () => {
  assert.deepEqual(createShare().validate({}).issues, ['empty']);
});
test('图片过大被拒', () => {
  const r = createShare().validate({ imageBytes: 6 * 1024 * 1024, images: 1 });
  assert.ok(r.issues.includes('image_too_large'));
});
test('图片过多被拒', () => {
  assert.ok(createShare().validate({ images: 10 }).issues.includes('too_many_images'));
});
test('合法内容通过', () => {
  assert.equal(createShare().validate({ images: 1, text: 'hi' }).ok, true);
});
test('分享成功', async () => {
  const r = await createShare().share('chat', { text: 'x' }, async () => 'done');
  assert.equal(r.value, 'done');
});
test('用户取消单独标记', async () => {
  const r = await createShare().share('chat', { text: 'x' }, async () => {
    const e = new Error('cancel'); e.code = 'USER_CANCELLED'; throw e;
  });
  assert.equal(r.reason, 'cancelled');
});
test('错误与取消分开', async () => {
  const r = await createShare().share('chat', { text: 'x' }, async () => { throw new Error('boom'); });
  assert.equal(r.reason, 'error');
});
test('非法内容不调用 run', async () => {
  let called = 0;
  await createShare().share('chat', {}, async () => { called++; });
  assert.equal(called, 0);
});

// ---- 数 1：渠道过滤 = 已安装 × 内容支持 ----

test('未安装的渠道不展示：不再「点了没反应」', () => {
  const r = createShare().channelsFor({ text: 'hi' }, targets);
  assert.deepEqual(r.map((t) => t.id), ['chat', 'sms', 'copy']);
});
test('带图片时：未安装的、且不支持图片的都要去掉', () => {
  const r = createShare().channelsFor({ images: 1, text: 'hi' }, targets);
  assert.deepEqual(r.map((t) => t.id), ['chat']);
});
test('可展示数 = 已安装 × 支持该内容类型的渠道数', () => {
  // 4 个配置：3 个已安装；其中支持图片的已安装渠道只有 chat
  assert.equal(visibleChannelCount(targets, { contentType: 'text' }), 3);
  assert.equal(visibleChannelCount(targets, { contentType: 'image' }), 1);
});
test('安装状态缺省视为未安装：拿不准就别列', () => {
  assert.equal(canCarry({ supportsText: true }, 'text'), true);
  assert.equal(filterTargets([{ id: 'x', supportsText: true }], { contentType: 'text' }).length, 0);
});
test('同一份渠道配置重放两次得到同一份列表', () => {
  const a = createShare().channelsFor({ images: 1 }, targets).map((t) => t.id);
  const b = createShare().channelsFor({ images: 1 }, targets).map((t) => t.id);
  assert.deepEqual(a, b);
  // 输入顺序不会因内部排序被改写
  assert.deepEqual([...a], ['chat']);
});
test('连续两次分享计划一致（确定性）', () => {
  const s = createShare({ latencies: { chat: [900, 950, 1000, 1200] } });
  const p1 = s.plan(targets, { images: 1, text: 'hi', summaryUrl: 'https://s/1' });
  const p2 = s.plan(targets, { images: 1, text: 'hi', summaryUrl: 'https://s/1' });
  assert.deepEqual(p1, p2);
});

// ---- 数 3：按能力降级 ----

test('支持图片的渠道原样发图片', () => {
  const d = degradeFor(targets[0], { images: 1, text: 'hi' });
  assert.equal(d.kind, 'image');
  assert.deepEqual(d.steps, []);
});
test('不支持图片退成文本 + 摘要页链接，不是原始资源链接', () => {
  const d = degradeFor(targets[1], {
    images: 1, text: 'hi', summaryUrl: 'https://s/1', imageUrl: 'https://cdn/a.png',
  });
  assert.equal(d.kind, 'text+link');
  assert.equal(d.payload.link, 'https://s/1');
  assert.equal(d.payload.link.includes('cdn/a.png'), false);
  assert.deepEqual(d.steps, ['drop_image', 'text_with_summary_link']);
});
test('没有摘要页链接就退成纯文本', () => {
  const d = degradeFor(targets[1], { images: 1, text: 'hi' });
  assert.equal(d.kind, 'text');
  assert.deepEqual(d.steps, ['drop_image', 'text_only']);
});
test('连文本都不收的渠道被隐藏，不会硬发', () => {
  const d = degradeFor({ id: 'x', supportsText: false, supportsImage: true }, { images: 1, text: 'hi' });
  assert.equal(d.kind, 'none');
  assert.equal(d.steps.includes('unsupported'), true);
});
test('纯文本内容不加链接', () => {
  const d = degradeFor(targets[0], { text: 'hi', summaryUrl: 'https://s/1' });
  assert.equal(d.kind, 'text');
  assert.equal(d.payload.text, 'hi');
});
test('降级内容类型只由渠道能力与内容决定', () => {
  assert.equal(contentTypeOf({ text: 'x' }), 'text');
  assert.equal(contentTypeOf({ images: 1 }), 'image');
  assert.equal(contentTypeOf({ imageBytes: 100 }), 'image');
});

// ---- 数 2：回传超时按该渠道 P90 定 ----

test('超时取该渠道历史回调耗时的 P90', () => {
  // 10 个样本的 P90（最近秩）= 第 9 个 = 2500
  const samples = [800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 2500, 9000];
  assert.equal(timeoutFor(samples), 2500);
});
test('超时不是均值也不是 P99', () => {
  const samples = [800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 2500, 9000];
  const p90 = timeoutFor(samples);
  const p99 = timeoutFor(samples, { quantile: 0.99 });
  assert.ok(p90 > 800 && p90 <= p99);
  // P99 原始值 9000 会被用户耐心上限夹到 8000，仍明显长于 P90
  assert.equal(p99, DEFAULT_TIMEOUT.maxWaitMs);
  assert.equal(timeoutFor(samples, { maxWaitMs: 60_000, quantile: 0.99 }), 9000);
});
test('超时夹到用户耐心上限：再长人已经走了', () => {
  assert.equal(timeoutFor([60_000, 70_000]), DEFAULT_TIMEOUT.maxWaitMs);
});
test('超时不低于下限', () => {
  assert.equal(timeoutFor([1, 2, 3]), DEFAULT_TIMEOUT.floorMs);
});
test('无历史样本用兜底值', () => {
  assert.equal(timeoutFor([]), DEFAULT_TIMEOUT.defaultMs);
  assert.equal(createShare().timeoutMsFor('nope'), DEFAULT_TIMEOUT.defaultMs);
});
test('每个渠道阈值各自定，不共用一个数', () => {
  const s = createShare({ latencies: { chat: [400, 500, 600], sms: [1500, 1800, 2000] } });
  assert.ok(s.timeoutMsFor('sms') > s.timeoutMsFor('chat'));
});

// ---- 超时兜底：界面不会一直停在「分享中」 ----

// 手动时钟 + 可控定时器，测试不依赖真实时间
function manualTimers() {
  let t = 0;
  let seq = 0;
  const pending = new Map();
  const timers = {
    now: () => t,
    set(fn, ms) { const id = ++seq; pending.set(id, { at: t + ms, fn }); return id; },
    clear(id) { pending.delete(id); },
    // 前推到 at，触发所有到期定时器
    advanceTo(at) {
      t = Math.max(t, at);
      const due = [...pending.entries()].filter(([, p]) => p.at <= t).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      for (const [id, p] of due) { pending.delete(id); p.fn(); }
    },
    pendingCount: () => pending.size,
  };
  return timers;
}

async function flush() { await new Promise((r) => setImmediate(r)); }

test('渠道不回调：到点判超时结束，而不是一直分享中', async () => {
  const timers = manualTimers();
  const s = createShare({ latencies: { chat: [500, 500, 600, 700, 800] }, timers, now: timers.now });
  // run 永不结束，模拟渠道不保证回调
  const run = () => new Promise(() => {});
  const p = s.shareWithTimeout(targets[0], { text: 'hi' }, run);
  await flush();
  timers.advanceTo(s.timeoutMsFor('chat'));
  const r = await p;
  assert.equal(r.reason, 'timeout');
  assert.equal(r.timeoutMs, s.timeoutMsFor('chat'));
});
test('超时后晚到的回调被丢弃：不会把已完成翻回分享中', async () => {
  const timers = manualTimers();
  let finishLate;
  const run = () => new Promise((res) => { finishLate = () => res('late'); });
  const s = createShare({ latencies: { chat: [400, 450] }, timers, now: timers.now });
  const p = s.shareWithTimeout(targets[0], { text: 'hi' }, run);
  await flush();
  timers.advanceTo(s.timeoutMsFor('chat'));
  const r = await p;
  assert.equal(r.reason, 'timeout');
  assert.equal(r.lateCallbacks, 0);
  finishLate();
  await flush();
  assert.equal(r.lateCallbacks, 1); // 晚到结果只计数，不改变结果
  assert.equal(r.reason, 'timeout');
});
test('超时前正常回调：返回成功，且定时器被清理', async () => {
  const timers = manualTimers();
  const s = createShare({ timers, now: timers.now, latencies: { chat: [9000] } });
  const p = s.shareWithTimeout(targets[0], { text: 'hi' }, async () => 'ok');
  await flush();
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(timers.pendingCount(), 0);
});
test('没安装的渠道直接拦下并提示安装', async () => {
  let called = 0;
  const r = await createShare().shareWithTimeout(targets[3], { text: 'hi' }, async () => { called++; });
  assert.equal(r.reason, 'not_installed');
  assert.equal(r.showInstallHint, true);
  assert.equal(called, 0);
});
test('降级内容真正传给渠道：图片渠道收到文本 + 摘要页链接', async () => {
  const s = createShare();
  let got = null;
  await s.shareWithTimeout(targets[1], {
    images: 1, text: 'hi', summaryUrl: 'https://s/1', imageUrl: 'https://cdn/a.png',
  }, async (t, payload) => { got = payload; });
  assert.deepEqual(got, { text: 'hi', link: 'https://s/1' });
});
test('批量分享：隐藏的渠道带原因，发送的按各自阈值', async () => {
  const timers = manualTimers();
  const s = createShare({ timers, now: timers.now, latencies: { chat: [500], sms: [1000] } });
  // 内容只有文本：所有已安装渠道都能发；未安装的 weibo 被隐藏
  const p = s.shareAll(targets, { text: 'hi', summaryUrl: 'https://s/1' }, async () => 'ok');
  await flush();
  const r = await p;
  assert.deepEqual(r.hidden.map((h) => h.id), ['weibo']);
  assert.equal(r.hidden[0].reason, 'not_installed');
  assert.deepEqual(r.results.map((x) => x.id), ['chat', 'sms', 'copy']);
  assert.equal(r.results.every((x) => x.ok), true);
});

test('批量分享带图片：不支持图片的渠道降级发送，未安装的隐藏', async () => {
  const timers = manualTimers();
  const s = createShare({ timers, now: timers.now });
  const payload = { images: 1, text: 'hi', summaryUrl: 'https://s/1' };
  const p = s.shareAll(targets, payload, async () => 'ok');
  await flush();
  const r = await p;
  assert.deepEqual(r.hidden.map((h) => h.id), ['weibo']);
  assert.deepEqual(r.results.map((x) => x.id), ['chat', 'sms', 'copy']);
  assert.equal(r.results[0].contentType, 'image');
  assert.equal(r.results[1].contentType, 'text+link');
  assert.equal(r.results[2].contentType, 'text+link');
});

// ---- 两种渠道选择方式的对照 ----

test('一次性全列 vs 折叠低频：按耗时与到达率排序选一个', () => {
  const { winner, ranked } = comparePresentation([
    { name: 'all', scanMs: 200, perItemMs: 60, items: 12, expandMs: 0, reachRate: 0.9 },
    { name: 'frequency-fold', scanMs: 100, perItemMs: 60, items: 5, expandMs: 700, reachRate: 0.8 },
  ]);
  assert.equal(winner, 'all');
  assert.equal(ranked.length, 2);
});
test('折叠低频在渠道多、目标常在前几个时更省时', () => {
  const { winner } = comparePresentation([
    { name: 'all', scanMs: 200, perItemMs: 80, items: 20, expandMs: 0, reachRate: 0.75 },
    { name: 'frequency-fold', scanMs: 100, perItemMs: 80, items: 5, expandMs: 300, reachRate: 0.95 },
  ]);
  assert.equal(winner, 'frequency-fold');
});
test('两项都相同时按固定顺序破并列（确定性）', () => {
  const { ranked } = comparePresentation([
    { name: 'b', scanMs: 100, perItemMs: 0, items: 0, expandMs: 0, reachRate: 0.5 },
    { name: 'a', scanMs: 100, perItemMs: 0, items: 0, expandMs: 0, reachRate: 0.5 },
  ]);
  assert.deepEqual(ranked.map((r) => r.name), ['a', 'b']);
});

// ---- 端到端校准：三个结论误差不超过两成 ----

test('校准：三组结论对全量参考值误差都在 ±20% 内', () => {
  const r = runCalibration();
  assert.equal(r.allChecksPass, true);
  for (const c of r.checks) {
    if (typeof c.calib !== 'number') continue;
    const err = Math.abs(c.calib - c.reference) / Math.max(c.reference, 1e-9);
    assert.ok(err <= 0.2, `${c.metric}: ${c.calib} vs ${c.reference} (${(err * 100).toFixed(1)}%)`);
  }
});
test('校准：同一份分享内容重放两次得到同样的渠道列表', () => {
  const r = runCalibration();
  assert.equal(r.replayStable, true);
});
test('校准：降级策略与全量能力判定一致', () => {
  const r = runCalibration();
  assert.equal(r.calibration.degradationAgreement, 1);
});
