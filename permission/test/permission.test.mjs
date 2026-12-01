
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPermission, requestAll, COOLDOWN_MS, DAY_MS } from '../src/permission.mjs';

function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, set: (v) => { t = v; } };
}

test('初始 unknown', () => {
  assert.equal(createPermission().status('cam'), 'unknown');
});
test('同意后 granted', () => {
  const p = createPermission();
  assert.equal(p.request('cam', 'yes').status, 'granted');
});
test('拒绝后 denied', () => {
  const p = createPermission();
  assert.equal(p.request('cam', 'no').status, 'denied');
});
test('已授权跳过申请', () => {
  const p = createPermission();
  p.request('cam', 'yes');
  assert.equal(p.request('cam', 'no').skipped, true);
});
test('二次拒绝变 blocked', () => {
  const p = createPermission();
  p.request('cam', 'no');
  assert.equal(p.denyTwice('cam'), 'blocked');
});
test('blocked 必须去设置页', () => {
  const p = createPermission();
  p.request('cam', 'no'); p.denyTwice('cam');
  assert.equal(p.request('cam', 'yes').mustSettings, true);
});
test('重置回 unknown', () => {
  const p = createPermission();
  p.request('cam', 'yes');
  p.reset('cam');
  assert.equal(p.status('cam'), 'unknown');
});
test('批量全部同意', async () => {
  const p = createPermission();
  const r = await requestAll(p, ['a', 'b'], async () => 'yes');
  assert.equal(r.allGranted, true);
});
test('批量有拒绝则汇总失败', async () => {
  const p = createPermission();
  const r = await requestAll(p, ['a', 'b'], async (x) => (x === 'a' ? 'yes' : 'no'));
  assert.equal(r.allGranted, false);
  assert.equal(r.results.length, 2);
});
test('批量跳过已授权', async () => {
  const p = createPermission();
  p.request('a', 'yes');
  let asked = 0;
  await requestAll(p, ['a', 'b'], async () => { asked++; return 'yes'; });
  assert.equal(asked, 1);
});

// ---- 数 1：并发串行化 ----
test('三个并发调用只弹一次窗，后到的复用同一结果', async () => {
  const clock = fakeClock();
  const p = createPermission({ now: clock.now });
  let prompts = 0;
  const ask = async () => { prompts++; return 'yes'; };
  const rs = await Promise.all([p.ensure('cam', ask), p.ensure('cam', ask), p.ensure('cam', ask)]);
  assert.equal(prompts, 1);
  assert.equal(rs[0].prompts, 1);
  assert.equal(rs[1].prompts, 0);
  assert.equal(rs[2].prompts, 0);
  assert.equal(rs[1].shared, true);
  assert.ok(rs.every((r) => r.status === 'granted'));
});

test('同一串并发调用重放两次，弹出次数相同（确定性）', async () => {
  const run = async () => {
    const p = createPermission();
    let prompts = 0;
    const ask = async () => { prompts++; return 'no'; };
    await Promise.all([p.ensure('cam', ask), p.ensure('cam', ask), p.ensure('cam', ask)]);
    return prompts;
  };
  assert.equal(await run(), await run());
});

// ---- 三种结果分别处理 ----
test('granted / denied / blocked 三种结果分流，永久拒绝不被当临时拒绝重试', async () => {
  const p = createPermission();
  let prompts = 0;
  const ask = async () => { prompts++; return 'never'; }; // 永久拒绝
  const r1 = await p.ensure('cam', ask);
  assert.equal(r1.status, 'blocked');
  assert.equal(r1.mustSettings, true);
  // 之后再要：直接设置页，不再弹窗
  const r2 = await p.ensure('cam', ask);
  assert.equal(r2.status, 'blocked');
  assert.equal(r2.mustSettings, true);
  assert.equal(prompts, 1);
});

test('临时拒绝与永久拒绝返回不同状态，不混合处理', async () => {
  const p = createPermission();
  const denied = await p.ensure('a', async () => 'no');
  const blocked = await p.ensure('b', async () => 'never');
  assert.equal(denied.status, 'denied');
  assert.equal(denied.mustSettings, false);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.mustSettings, true);
});

// ---- 数 2：冷却期七天，误差不超过两成 ----
test('冷却期常量为七天，且落在 ±20% 容差内', () => {
  assert.equal(COOLDOWN_MS, 7 * DAY_MS);
  const lower = 0.8 * 7 * DAY_MS;
  const upper = 1.2 * 7 * DAY_MS;
  assert.ok(COOLDOWN_MS >= lower && COOLDOWN_MS <= upper);
});

test('冷却期内拒绝再问不弹窗，到期后才允许再问', async () => {
  const clock = fakeClock();
  const p = createPermission({ now: clock.now });
  let prompts = 0;
  const ask = async () => { prompts++; return 'no'; };

  await p.ensure('cam', ask);
  assert.equal(prompts, 1);

  // 第六天：还在冷却，不弹窗
  clock.advance(6 * DAY_MS);
  const early = await p.ensure('cam', ask);
  assert.equal(early.cooldown, true);
  assert.equal(early.prompts, 0);
  assert.equal(prompts, 1);
  assert.ok(early.retryAfter > 0);

  // 第七天后：冷却结束，允许再问一次
  clock.advance(1 * DAY_MS + 1);
  const again = await p.ensure('cam', ask);
  assert.equal(again.status, 'denied');
  assert.equal(again.prompts, 1);
  assert.equal(prompts, 2);
});

test('冷却期内并发调用同样零弹窗', async () => {
  const clock = fakeClock();
  const p = createPermission({ now: clock.now });
  let prompts = 0;
  const ask = async () => { prompts++; return 'no'; };
  await p.ensure('cam', ask);
  clock.advance(DAY_MS);
  const rs = await Promise.all([p.ensure('cam', ask), p.ensure('cam', ask)]);
  assert.equal(prompts, 1);
  assert.ok(rs.every((r) => r.cooldown === true));
});

// ---- 数 3：核心功能由缺失时可用性为零判定，不适用冷却 ----
test('availability 为 0 即核心功能，拒绝后直接引导设置页，不走冷却', async () => {
  const clock = fakeClock();
  const p = createPermission({ now: clock.now });
  p.describe('core', { availability: 0 });
  let prompts = 0;
  const ask = async () => { prompts++; return 'no'; };

  const r1 = await p.ensure('core', ask);
  assert.equal(r1.status, 'denied');
  assert.equal(r1.mustSettings, true);
  assert.equal(r1.core, true);

  // 立刻再要（冷却期内）：核心功能不等冷却，仍是设置页引导，不弹窗
  clock.advance(DAY_MS);
  const r2 = await p.ensure('core', ask);
  assert.equal(r2.mustSettings, true);
  assert.equal(r2.prompts, 0);
  assert.equal(prompts, 1);
  assert.equal(p.cooldownLeft('core'), 0);
});

test('非核心功能 availability 非 0，受冷却期约束', () => {
  const clock = fakeClock();
  const p = createPermission({ now: clock.now });
  p.describe('normal', { availability: 0.5 });
  p.request('normal', 'no');
  assert.ok(p.cooldownLeft('normal') > 0);
});

// ---- 例外：系统一次性权限豁免冷却 ----
test('oneshot 权限拒绝后豁免冷却，下次调用立即重新申请', async () => {
  const clock = fakeClock();
  const p = createPermission({ now: clock.now });
  p.describe('once', { kind: 'oneshot' });
  let prompts = 0;
  const ask = async () => { prompts++; return 'no'; };

  await p.ensure('once', ask);
  assert.equal(prompts, 1);
  clock.advance(DAY_MS); // 普通权限此时还在冷却
  const r = await p.ensure('once', ask);
  assert.equal(r.cooldown, undefined);
  assert.equal(r.prompts, 1);
  assert.equal(prompts, 2);
});

test('oneshot 授权被消费后回 unknown，再次调用重新申请', async () => {
  const p = createPermission();
  p.describe('once', { kind: 'oneshot' });
  p.request('once', 'yes');
  assert.equal(p.status('once'), 'granted');
  assert.equal(p.consume('once'), true);
  assert.equal(p.status('once'), 'unknown');
  assert.equal(p.consume('once'), false); // unknown 上消费无效
});

test('普通权限不响应 consume', () => {
  const p = createPermission();
  p.request('cam', 'yes');
  assert.equal(p.consume('cam'), false);
  assert.equal(p.status('cam'), 'granted');
});

test('不同权限的并发互不阻塞，各自只弹一次', async () => {
  const p = createPermission();
  let prompts = 0;
  const ask = async (x) => { prompts++; return x === 'a' ? 'yes' : 'no'; };
  const rs = await Promise.all([
    p.ensure('a', ask), p.ensure('a', ask),
    p.ensure('b', ask), p.ensure('b', ask),
  ]);
  assert.equal(prompts, 2);
  assert.deepEqual(rs.map((r) => r.status), ['granted', 'granted', 'denied', 'denied']);
});
