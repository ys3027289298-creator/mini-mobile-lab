import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavStack } from '../src/nav.mjs';
import { createNavPersistence, createMemoryStorage } from '../src/persistence.mjs';
import { SNAPSHOT_MAX_AGE_MS, normalizeNavConfig, depthOf, ancestorsOf, planCompletion, snapshotUsable } from '../src/policy.mjs';
import { chooseJumpStrategy, scoreStrategies, rankStrategies, defaultGuards, runDirect, runReplay } from '../src/jump.mjs';

// 导航配置：父子关系由 parent 声明，不从页面名猜。
const cfg = normalizeNavConfig({
  nodes: [
    { route: '/', parent: null },
    { route: '/list', parent: '/' },
    { route: '/list/item', parent: '/list' },
    { route: '/shop', parent: '/list' },
    { route: '/promo', parent: null, kind: 'modal' },
  ],
});

function nav() { return createNavStack({ config: cfg }); }
function clockAt(t) { return () => t; }

// ---------- 补全的层数规则 ----------

test('补全层数 = 目标页在层级里的深度（两层链）', () => {
  const n = nav();
  const r = n.enterFromPush({ route: '/list/item', params: { id: '42' } });
  assert.equal(r.ok, true);
  assert.equal(r.depthInHierarchy, 2); // / → /list
  assert.equal(r.mode, 'complete');
  // 深度 2 的下层 + 目标页自己 = 3 层
  assert.equal(n.depth, 3);
  assert.deepEqual(n.structure().map((s) => s.route), ['/', '/list', '/list/item']);
});

test('补全层数随目标页深度变化（同级页深度不同）', () => {
  const one = nav(); one.enterFromPush({ route: '/list' });
  assert.equal(one.depth, 2); // 只补 '/' 一层
  const three = createNavStack({ config: normalizeNavConfig({ nodes: [
    { route: '/', parent: null }, { route: '/a', parent: '/' }, { route: '/a/b', parent: '/a' }, { route: '/a/b/c', parent: '/a/b' },
  ] }) });
  three.enterFromPush({ route: '/a/b/c' });
  assert.equal(three.depth, 4); // 补 3 层 + 目标页
});

test('层级从配置算，不从页面名猜', () => {
  // '/x/y' 名字上像两层，但配置只声明了 '/x/y' 的父是 '/' → 深度 1
  const c = normalizeNavConfig({ nodes: [{ route: '/', parent: null }, { route: '/x/y', parent: '/' }] });
  assert.equal(depthOf(c, '/x/y'), 1);
  assert.deepEqual(ancestorsOf(c, '/x/y'), ['/']);
});

test('未登记路由不猜层级，明确拒绝补全', () => {
  const n = nav();
  assert.deepEqual(n.enterFromPush({ route: '/unknown/deep' }), { ok: false, reason: 'unknown_route' });
  assert.equal(n.depth, 1);
});

test('断链/成环的配置拒绝补全而不是造半截栈', () => {
  const broken = normalizeNavConfig({ nodes: [{ route: '/a', parent: '/nope' }] });
  const b = planCompletion(broken, '/a');
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'broken_chain');
  const cyc = normalizeNavConfig({ nodes: [{ route: '/a', parent: '/b' }, { route: '/b', parent: '/a' }] });
  assert.equal(planCompletion(cyc, '/a').reason, 'cycle');
});

test('弹窗类页面没有下层，不补全', () => {
  const n = nav();
  const r = n.enterFromPush({ route: '/promo' });
  assert.equal(r.ok, true);
  assert.equal(r.modal, true);
  assert.equal(r.depthInHierarchy, 0);
  assert.equal(n.depth, 1);
  assert.deepEqual(n.structure().map((s) => s.route), ['/promo']);
});

test('补全之后能一路返回到首页', () => {
  const n = nav();
  n.enterFromPush({ route: '/list/item' });
  assert.equal(n.back().current.route, '/list');
  assert.equal(n.back().current.route, '/');
  assert.equal(n.back().reason, 'at_root'); // 到根才退出
});

test('补底层数 = 2 时返回两次才到首页（不是一次退出）', () => {
  const n = nav();
  n.enterFromPush({ route: '/list/item' });
  const b1 = n.back();
  const b2 = n.back();
  assert.equal(b1.current.route, '/list');
  assert.equal(b2.current.route, '/');
});

// ---------- 构造页面的标记 ----------

test('补出来的下层都标记为仅用于返回，目标页不标记', () => {
  const n = nav();
  n.enterFromPush({ route: '/list/item', params: { id: '42' } });
  assert.deepEqual(n.structure(), [
    { route: '/', params: {}, backOnly: true },
    { route: '/list', params: {}, backOnly: true },
    { route: '/list/item', params: { id: '42' }, backOnly: false },
  ]);
  assert.equal(n.syntheticCount, 2);
  assert.equal(n.onBackOnly, false);
});

test('停在构造页上时普通跳转被拒绝（不参与正常跳转）', () => {
  const n = nav();
  n.enterFromPush({ route: '/list/item' });
  n.back(); // 栈顶是构造的 /list
  assert.equal(n.onBackOnly, true);
  assert.equal(n.push('/shop', { x: '1' }).reason, 'back_only_top');
  assert.equal(n.replace('/shop').reason, 'back_only_top');
  assert.equal(n.depth, 2);
});

test('从构造页点入口要先实体化，拿到真实参数而非空参数', () => {
  const n = nav();
  n.enterFromPush({ route: '/list/item' });
  n.back(); // 停在构造的 /list
  const r = n.openFrom('/shop', { q: 'hot' }, { originParams: { tab: 'feed' } });
  assert.equal(r.ok, true);
  assert.equal(r.materialized, true);
  assert.equal(n.depth, 3);
  const shop = n.current;
  assert.equal(shop.route, '/shop');
  // 构造的 /list 已经带上了页面真实状态，而不是空 params
  const mid = n.structure()[1];
  assert.equal(mid.backOnly, false);
  assert.deepEqual(mid.params, { tab: 'feed' });
});

test('构造页标记随快照保存，恢复后仍是仅用于返回', () => {
  const n = nav();
  n.enterFromPush({ route: '/list/item', params: { id: '1' } });
  const snap = n.snapshot();
  assert.deepEqual(snap.map((s) => s.route), ['/', '/list', '/list/item']);
  assert.deepEqual(snap.map((s) => s.backOnly === true), [true, true, false]);
  const t = nav();
  t.restore(snap);
  assert.deepEqual(t.structure().map((s) => s.backOnly), [true, true, false]);
  // 恢复后返回结构一致；真实浏览路径不含构造层
  assert.deepEqual(t.realSnapshot().map((s) => s.route), ['/list/item']);
});

test('补全的栈结构确定：同一条推送重放两次逐字段相同', () => {
  const a = nav(); a.enterFromPush({ route: '/list/item', params: { id: '9' } });
  const b = nav(); b.enterFromPush({ route: '/list/item', params: { id: '9' } });
  assert.deepEqual(a.structure(), b.structure());
  // 含中途返回再进入的分支也一致
  a.back(); b.back();
  assert.deepEqual(a.structure(), b.structure());
});

// ---------- 快照的恢复条件 ----------

test('快照要带时间戳', () => {
  const n = nav();
  n.push('/list');
  const snap = n.snapshotWithTimestamp({ now: clockAt(1000) });
  assert.equal(snap.savedAt, 1000);
  assert.equal(snapshotUsable(snap, { now: clockAt(1000) }).ok, true);
  assert.equal(snapshotUsable({ stack: snap.stack }, { now: clockAt(1000) }).reason, 'bad_timestamp');
});

test('冷启动先恢复用户上次的栈，再压目标页', () => {
  const saved = nav();
  saved.push('/list');
  saved.push('/shop', { q: 'hot' });
  const snap = saved.snapshotWithTimestamp({ now: clockAt(1000) });

  const cold = nav();
  const r = cold.enterFromPush({ route: '/list/item', params: { id: '7' }, snapshot: snap, now: clockAt(60_000) });
  assert.equal(r.mode, 'restore');
  assert.deepEqual(cold.structure().map((s) => s.route), ['/', '/list', '/shop', '/list/item']);
  // 用户上次浏览的是 /shop，恢复出来的下层是它，而不是默认根
  assert.deepEqual(cold.structure()[2].params, { q: 'hot' });
});

test('太旧的快照不用：超过 24h 退回按层级补全', () => {
  const saved = nav(); saved.push('/list'); saved.push('/shop');
  const snap = saved.snapshotWithTimestamp({ now: clockAt(0) });
  const cold = nav();
  const r = cold.enterFromPush({ route: '/list/item', snapshot: snap, now: clockAt(SNAPSHOT_MAX_AGE_MS + 1) });
  assert.equal(r.mode, 'complete');
  assert.equal(r.reason, 'stale');
  assert.deepEqual(cold.structure().map((s) => s.route), ['/', '/list', '/list/item']);
});

test('24h 边界之内仍恢复', () => {
  const saved = nav(); saved.push('/list'); saved.push('/shop');
  const snap = saved.snapshotWithTimestamp({ now: clockAt(0) });
  const cold = nav();
  const r = cold.enterFromPush({ route: '/list/item', snapshot: snap, now: clockAt(SNAPSHOT_MAX_AGE_MS) });
  assert.equal(r.mode, 'restore');
});

test('未来时间戳/坏快照视为不可用', () => {
  const n = nav();
  assert.equal(snapshotUsable({ savedAt: 5000, stack: [{ route: '/' }] }, { now: clockAt(1000) }).reason, 'future_timestamp');
  assert.equal(snapshotUsable({ savedAt: 1000, stack: [] }, { now: clockAt(1000) }).reason, 'bad_stack');
  n.enterFromPush({ route: '/list', snapshot: { savedAt: 100, stack: [] }, now: clockAt(1000) });
  assert.equal(n.depth, 2); // 退回补全
});

test('应用已在运行时快照不覆盖当前真实栈', () => {
  const live = nav();
  live.push('/shop', { q: 'live' });
  const stale = nav(); stale.push('/list'); stale.push('/list/item');
  const snap = stale.snapshotWithTimestamp({ now: clockAt(10) });
  const r = live.enterFromPush({ route: '/list/item', snapshot: snap, now: clockAt(20) });
  assert.equal(r.mode, 'append');
  assert.deepEqual(live.structure().map((s) => s.route), ['/', '/shop', '/list/item']);
});

test('没有配置时退回旧行为并显式说明无法补全', () => {
  const n = createNavStack();
  const r = n.enterFromPush({ route: '/detail' });
  assert.equal(r.ok, true);
  assert.equal(r.completed, 0);
  assert.equal(r.reason, 'no_config');
});

test('持久化：存盘带 savedAt，读盘按年龄过滤', () => {
  const storage = createMemoryStorage();
  let t = 1000;
  const p = createNavPersistence({ storage, now: () => t });
  const n = nav(); n.push('/list'); n.push('/shop', { q: 'hot' });
  p.save(n);
  const raw = JSON.parse(storage.getItem(p.key));
  assert.equal(raw.savedAt, 1000);

  const fresh = p.loadSnapshot();
  assert.equal(fresh.savedAt, 1000);
  const cold = nav();
  const r = cold.enterFromPush({ route: '/list/item', snapshot: fresh, now: () => 1000 + 60_000 });
  assert.equal(r.mode, 'restore');

  t = 1000 + SNAPSHOT_MAX_AGE_MS + 1;
  const old = p.load();
  assert.equal(old.usable, false);
  assert.equal(old.reason, 'stale');
  assert.equal(p.loadSnapshot(), null);
  const cold2 = nav();
  cold2.enterFromPush({ route: '/list/item', snapshot: p.loadSnapshot(), now: () => t });
  assert.equal(cold2.structure()[0].route, '/');
});

// ---------- 两种跳转方式对照 ----------

test('两种跳转各算一次耗时与守卫覆盖率', () => {
  const s = scoreStrategies({ steps: 2, guardCount: 5 });
  assert.equal(s.direct.guardCoverage, 0);
  assert.equal(s.direct.guardsRun, 0);
  assert.equal(s.replay.guardCoverage, 1);
  assert.equal(s.replay.guardsRun, 5);
  assert.ok(s.direct.jumpMs < s.replay.jumpMs);
});

test('补全构造下层场景选直接改栈（守卫本就不该参与）', () => {
  const r = chooseJumpStrategy({ steps: 2, guardCount: 5, requiredCoverage: 0 });
  assert.equal(r.chosen.name, 'direct');
  assert.deepEqual(r.ranked.map((x) => x.name), ['direct', 'replay']);
});

test('真实用户跳转要求守卫全覆盖时选重走导航流程', () => {
  const r = chooseJumpStrategy({ steps: 1, guardCount: 5, requiredCoverage: 1 });
  assert.equal(r.chosen.name, 'replay');
  assert.deepEqual(r.ranked.map((x) => x.name), ['replay', 'direct']);
});

test('排序平手有固定次序，重放稳定', () => {
  const r1 = rankStrategies([{ name: 'replay', jumpMs: 1, guardCoverage: 1 }, { name: 'direct', jumpMs: 1, guardCoverage: 1 }], { requiredCoverage: 0 });
  const r2 = rankStrategies([{ name: 'direct', jumpMs: 1, guardCoverage: 1 }, { name: 'replay', jumpMs: 1, guardCoverage: 1 }], { requiredCoverage: 0 });
  assert.deepEqual(r1.ranked.map((x) => x.name), r2.ranked.map((x) => x.name));
  assert.equal(r1.chosen.name, 'direct');
});

test('direct 绕过守卫；replay 被守卫拦下时栈不动', () => {
  const n = nav(); n.push('/list');
  const d = runDirect(n, [{ route: '/shop', params: { q: 'x' } }]);
  assert.deepEqual(d.guardsSkipped, ['route_declared', 'param_required', 'auth', 'dedupe', 'same_route']);
  assert.equal(n.current.route, '/shop');

  const m = nav(); m.push('/list');
  const guards = defaultGuards({ loggedIn: false });
  const r = runReplay(m, { route: '/list/item', params: { id: '1' } }, guards, { requiresAuth: true });
  assert.equal(r.ok, false);
  assert.equal(r.stoppedAt, 'auth');
  assert.equal(m.current.route, '/list');
});

test('replay 通过全部守卫后与 direct 得到同一个栈', () => {
  const a = nav(); a.push('/list');
  const b = nav(); b.push('/list');
  const guards = defaultGuards({ loggedIn: true });
  runDirect(a, [{ route: '/', params: {} }, { route: '/list', params: {} }]);
  a.push('/shop', { q: 'hot' });
  runReplay(b, { route: '/shop', params: { q: 'hot' } }, guards, {});
  assert.deepEqual(a.structure(), b.structure());
});
