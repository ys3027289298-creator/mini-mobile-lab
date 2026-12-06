
// 新手引导反馈需求的验收测试：
// 版本号判断、首次安装/升级分流、千分之一迁移指标、跳过独立标记、
// 账号合并（已完成优先）、权限感知跳步、重放确定性、控制器端到端串接。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPermission } from '../../permission/src/permission.mjs';
import {
  parseVersion,
  compareVersion,
  classifyInstall,
  variantForInstall,
  GUIDE_BASIC,
  GUIDE_WHATSNEW,
  BASIC_GUIDE_STEPS,
  WHATS_NEW_STEPS,
  decideGuide,
  shouldShow,
  markCompleted,
  markSkipped,
  recordStatus,
  hasCompletionMarker,
  missingMarkerRate,
  misjudgedRate,
  auditMigration,
  isMigrationClean,
  migrateLegacyUsers,
  mergeRecords,
  syncOnboard,
  planGuideSteps,
  nextAccessibleIndex,
  permissionStatusOf,
  stepRequiredPermissions,
  applyPermissionAnswer,
  createOnboard,
  MIGRATION_MISSING_RATE_LIMIT,
} from '../src/onboard.mjs';

const RELEASE = Date.parse('2026-11-01T00:00:00Z');
const OLD_INSTALL = Date.parse('2020-01-01T00:00:00Z');
const NEW_INSTALL = Date.parse('2026-12-01T00:00:00Z');

// ---------------------------------------------------------------------------
// 版本号
// ---------------------------------------------------------------------------

test('版本解析兼容两段与三段', () => {
  assert.deepEqual(parseVersion('1.0'), { major: 1, minor: 0, patch: 0, pre: null });
  assert.equal(parseVersion('2.4.1').major, 2);
  assert.equal(parseVersion('v3.2').minor, 2);
  assert.equal(parseVersion('not-a-version'), null);
  assert.equal(parseVersion(null), null);
});

test('版本比较顺序正确', () => {
  assert.equal(compareVersion('1.0', '1.1'), -1);
  assert.equal(compareVersion('1.9', '2.0'), -1);
  assert.equal(compareVersion('2.0.0', '2.0'), 0);
  assert.equal(compareVersion('2.1', '2.0.9'), 1);
  assert.throws(() => compareVersion('x', '1.0'), /bad version/);
});

// ---------------------------------------------------------------------------
// 安装类型与内容分流
// ---------------------------------------------------------------------------

test('安装时间早于发布时间判定为升级用户', () => {
  assert.equal(classifyInstall({ installedAt: OLD_INSTALL, releaseAt: RELEASE }), 'upgrade');
});

test('安装时间晚于或等于发布时间判定为首次安装', () => {
  assert.equal(classifyInstall({ installedAt: NEW_INSTALL, releaseAt: RELEASE }), 'fresh');
  assert.equal(classifyInstall({ installedAt: RELEASE, releaseAt: RELEASE }), 'fresh');
});

test('时间信息缺失时分类为 unknown', () => {
  assert.equal(classifyInstall({}), 'unknown');
  assert.equal(classifyInstall({ installedAt: OLD_INSTALL }), 'unknown');
});

test('升级给新增内容，首次安装给基础内容', () => {
  assert.equal(variantForInstall('upgrade'), GUIDE_WHATSNEW);
  assert.equal(variantForInstall('fresh'), GUIDE_BASIC);
  assert.equal(variantForInstall('unknown'), GUIDE_BASIC);
});

// ---------------------------------------------------------------------------
// 核心缺陷：标记缺失的老用户不能被当成新用户看基础引导
// ---------------------------------------------------------------------------

test('无标记的老用户按安装时间分流到新增引导', () => {
  const d = decideGuide(null, { currentVersion: '2.0.0', installedAt: OLD_INSTALL, releaseAt: RELEASE });
  assert.equal(d.show, true);
  assert.equal(d.reason, 'legacy_missing_marker');
  assert.equal(d.variant, GUIDE_WHATSNEW);
  assert.equal(d.missingMarker, true);
  assert.equal(d.installKind, 'upgrade');
  assert.deepEqual(d.steps.map((s) => s.id), WHATS_NEW_STEPS.map((s) => s.id));
});

test('无标记的新安装用户看到基础引导', () => {
  const d = decideGuide(null, { currentVersion: '2.0.0', installedAt: NEW_INSTALL, releaseAt: RELEASE });
  assert.equal(d.show, true);
  assert.equal(d.reason, 'fresh_install');
  assert.equal(d.variant, GUIDE_BASIC);
  assert.deepEqual(d.steps.map((s) => s.id), BASIC_GUIDE_STEPS.map((s) => s.id));
});

test('没有任何时间上下文的空记录按首次使用处理', () => {
  const d = decideGuide(null, { currentVersion: '1.0' });
  assert.equal(d.show, true);
  assert.equal(d.reason, 'first_time');
  assert.equal(d.variant, GUIDE_BASIC);
});

test('完成版本不低于当前版本时不再显示', () => {
  assert.equal(decideGuide({ completedVersion: '2.0.0' }, { currentVersion: '2.0.0' }).show, false);
  const d = decideGuide({ completedVersion: '2.1.0' }, { currentVersion: '2.0.0' });
  assert.equal(d.show, false);
  assert.equal(d.reason, 'completed');
});

test('完成版本低于当前版本进入升级判定并给新增内容', () => {
  const d = decideGuide({ completedVersion: '1.0.0' }, { currentVersion: '2.0.0' });
  assert.equal(d.show, true);
  assert.equal(d.reason, 'version_upgrade');
  assert.equal(d.variant, GUIDE_WHATSNEW);
  assert.equal(d.fromVersion, '1.0.0');
});

test('新策略默认任意版本差都分流；majorOnly 时同主版本保留旧门控', () => {
  assert.equal(decideGuide({ completedVersion: '1.0' }, { currentVersion: '1.2' }).show, true);
  const gated = decideGuide({ completedVersion: '1.0' }, { currentVersion: '1.2', majorOnly: true });
  assert.equal(gated.show, false);
  assert.equal(gated.reason, 'same_major');
});

test('shouldShow 旧形态调用保持原规则与原因', () => {
  assert.equal(shouldShow(null, { currentVersion: '1.0' }).reason, 'first_time');
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '1.0' }).reason, 'done');
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '1.2' }).reason, 'same_major');
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '2.0' }).show, true);
  assert.equal(shouldShow({ completedVersion: '1.0' }, { currentVersion: '1.1', majorOnly: false }).reason, 'version_changed');
});

test('shouldShow 带入安装上下文后走新版本化策略', () => {
  const d = shouldShow(null, { currentVersion: '2.0.0', installedAt: OLD_INSTALL, releaseAt: RELEASE });
  assert.equal(d.variant, GUIDE_WHATSNEW);
});

// ---------------------------------------------------------------------------
// 跳过与完成分离
// ---------------------------------------------------------------------------

test('跳过只写跳过标记，不写完成标记', () => {
  const r = markSkipped(null, '2.0.0', { now: 100, index: 2 });
  assert.equal(r.skippedVersion, '2.0.0');
  assert.equal(r.skippedAt, 100);
  assert.equal(r.skipCount, 1);
  assert.equal(r.completedVersion, null);
  assert.equal(hasCompletionMarker(r), false);
  assert.equal(recordStatus(r, '2.0.0'), 'skipped');
});

test('标记更新不可变，不改输入记录', () => {
  const input = { completedVersion: '1.0.0' };
  const out = markSkipped(input, '2.0.0', { now: 1 });
  assert.equal(input.skippedVersion, undefined);
  assert.equal(out.completedVersion, '1.0.0'); // 已有完成标记保留
});

test('同版本跳过之后自动启动不再弹，重放两次判断一致', () => {
  const record = markSkipped(null, '2.0.0', { now: 1, index: 1 });
  const ctx = { currentVersion: '2.0.0' };
  const a = decideGuide(record, ctx);
  const b = decideGuide(record, ctx);
  assert.equal(a.show, false);
  assert.equal(a.reason, 'skipped');
  assert.deepEqual(a, b);
});

test('跳过之后可以从设置手动重新进入', () => {
  const record = markSkipped(null, '2.0.0', { now: 1 });
  const d = decideGuide(record, { currentVersion: '2.0.0', auto: false });
  assert.equal(d.show, true);
  assert.equal(d.reason, 'manual_reopen');
});

test('跳过的是旧版本时，新版本仍会引导新增内容', () => {
  const record = markSkipped(null, '1.0.0', { now: 1 });
  const d = decideGuide(record, { currentVersion: '2.0.0' });
  assert.equal(d.show, true);
  assert.equal(d.variant, GUIDE_WHATSNEW);
  assert.equal(d.reason, 'version_upgrade');
});

test('跳过之后真正完成，完成标记生效且不再显示', () => {
  let record = markSkipped(null, '2.0.0', { now: 1 });
  record = markCompleted(record, '2.0.0', { now: 2 });
  assert.equal(record.completedVersion, '2.0.0');
  assert.equal(record.skippedVersion, '2.0.0'); // 跳过历史保留
  assert.equal(decideGuide(record, { currentVersion: '2.0.0' }).reason, 'completed');
});

// ---------------------------------------------------------------------------
// 迁移度量：标记缺失数 / 总用户数，千分之一阈值
// ---------------------------------------------------------------------------

test('缺失比例按公式计算并提供题目别名', () => {
  const users = [{ onboard: { completedVersion: '1.0' } }, {}, { onboard: {} }, null];
  assert.equal(auditMigration(users).missing, 3);
  assert.equal(missingMarkerRate(users), 0.75);
  assert.equal(misjudgedRate(users), missingMarkerRate(users));
});

test('千分之一边界：恰好 0.001 算干净，超过才算没迁干净', () => {
  assert.equal(MIGRATION_MISSING_RATE_LIMIT, 0.001);
  assert.equal(isMigrationClean(0.001), true);
  assert.equal(isMigrationClean(0.0011), false);
  const audit = auditMigration(Array.from({ length: 1000 }, (_, i) => ({ id: i })).map((u, i) => i === 0 ? u : { ...u, onboard: { completedVersion: '2.0.0' } }));
  assert.equal(audit.missing, 1);
  assert.equal(audit.rate, 0.001);
  assert.equal(audit.clean, true);
  assert.equal(audit.overLimit, false);
});

test('迁移作业回填老用户标记后，缺失比例降到千分之一以内', () => {
  const users = [];
  for (let i = 0; i < 590; i += 1) users.push({ id: `old-miss-${i}`, installedAt: OLD_INSTALL, lastVersion: '1.9.0' });
  for (let i = 0; i < 10; i += 1) users.push({ id: `old-mark-${i}`, installedAt: OLD_INSTALL, onboard: { completedVersion: '1.9.0' } });
  for (let i = 0; i < 399; i += 1) users.push({ id: `new-mark-${i}`, installedAt: NEW_INSTALL, onboard: { completedVersion: '2.0.0' } });
  users.push({ id: 'new-miss', installedAt: NEW_INSTALL });
  assert.equal(users.length, 1000);

  const before = auditMigration(users);
  assert.equal(before.missing, 591);
  assert.equal(before.clean, false);

  const result = migrateLegacyUsers(users, { currentVersion: '2.0.0', releaseAt: RELEASE, now: 1234 });
  assert.equal(result.backfilled, 590);
  assert.equal(result.audit.missing, 1);
  assert.equal(result.audit.rate, 0.001);
  assert.equal(result.audit.clean, true);

  const backfilled = result.users.find((u) => u.id === 'old-miss-0');
  assert.equal(backfilled.onboard.migrated, true);
  assert.equal(backfilled.onboard.completedVersion, '1.9.0');
  const oldDecision = decideGuide(backfilled.onboard, { currentVersion: '2.0.0', installedAt: OLD_INSTALL, releaseAt: RELEASE });
  assert.equal(oldDecision.variant, GUIDE_WHATSNEW);
  assert.notEqual(oldDecision.variant, GUIDE_BASIC);

  // 发布后安装、确实没有标记的新用户不伪造完成标记
  const genuineNew = result.users.find((u) => u.id === 'new-miss');
  assert.equal(genuineNew.onboard, undefined);
  assert.equal(decideGuide(null, { currentVersion: '2.0.0', installedAt: NEW_INSTALL, releaseAt: RELEASE }).variant, GUIDE_BASIC);
});

test('没有用户时比例为 0 且判定干净', () => {
  assert.equal(missingMarkerRate([]), 0);
  assert.equal(auditMigration([]).clean, true);
});

// ---------------------------------------------------------------------------
// 多端同步：登录时机 + 取更靠后的状态（已完成优先）
// ---------------------------------------------------------------------------

test('未登录只存本地，不上传账号', () => {
  const local = markCompleted(null, '2.0.0', { now: 1 });
  const out = syncOnboard({ local, account: null, loggedIn: false });
  assert.equal(out.mode, 'local');
  assert.equal(out.uploaded, false);
  assert.equal(out.record.completedVersion, '2.0.0');
});

test('登录后本地空记录与账号完成记录合并为完成', () => {
  const accountRecord = markCompleted(null, '2.0.0', { now: 100 });
  const out = syncOnboard({ local: null, account: accountRecord, loggedIn: true });
  assert.equal(out.mode, 'account');
  assert.equal(out.uploaded, true);
  assert.equal(out.record.completedVersion, '2.0.0');
  assert.equal(out.merge.winner, 'remote');
});

test('合并规则取更靠后的状态：完成优先于跳过，即使跳过时间更晚', () => {
  const merged = mergeRecords(
    markSkipped(null, '2.0.0', { now: 999 }),
    markCompleted(null, '2.0.0', { now: 100 }),
  );
  assert.equal(merged.record.completedVersion, '2.0.0');
  assert.equal(merged.winner, 'remote');
  assert.equal(merged.localState, 'skipped');
  assert.equal(merged.remoteState, 'completed');
});

test('两份完成记录合并取更高版本并保留字段并集', () => {
  const merged = mergeRecords(
    { completedVersion: '1.9.0', completedAt: 1, lastIndex: 2 },
    { completedVersion: '2.0.0', completedAt: 2, skipCount: 3 },
  );
  assert.equal(merged.record.completedVersion, '2.0.0');
  assert.equal(merged.record.completedAt, 2);
  assert.equal(merged.record.skipCount, 3);
  assert.equal(merged.record.lastIndex, 2);
});

test('手机完成、平板登录后不再被引导（控制器端到端）', () => {
  const accountStore = {
    data: null,
    load() { return this.data ? JSON.parse(this.data) : null; },
    save(r) { this.data = JSON.stringify(r); },
  };
  const phoneStorage = {
    data: null,
    load() { return this.data ? JSON.parse(this.data) : null; },
    save(r) { this.data = JSON.stringify(r); },
  };
  const phone = createOnboard({ currentVersion: '2.0.0', storage: phoneStorage, account: accountStore, now: () => 1000 });
  phone.launch();
  phone.complete();
  assert.equal(phoneStorage.load().completedVersion, '2.0.0');

  const loginOut = phone.login();
  assert.equal(loginOut.record.completedVersion, '2.0.0');
  assert.equal(accountStore.load().completedVersion, '2.0.0');

  const tabletStorage = {
    data: null,
    load() { return this.data ? JSON.parse(this.data) : null; },
    save(r) { this.data = JSON.stringify(r); },
  };
  const tablet = createOnboard({ currentVersion: '2.0.0', storage: tabletStorage, account: accountStore, now: () => 2000 });
  assert.equal(tablet.evaluate().show, true); // 登录前本地确实没有记录
  const merged = tablet.login();
  assert.equal(merged.record.completedVersion, '2.0.0');
  const after = tablet.evaluate();
  assert.equal(after.show, false);
  assert.equal(after.reason, 'completed');
});

// ---------------------------------------------------------------------------
// 引导与权限：依赖权限未授予的步骤自动跳过，不卡死
// ---------------------------------------------------------------------------

test('步骤权限声明兼容多种写法', () => {
  assert.deepEqual(stepRequiredPermissions({ requires: ['camera', 'mic'] }), ['camera', 'mic']);
  assert.deepEqual(stepRequiredPermissions({ permission: 'camera' }), ['camera']);
  assert.deepEqual(stepRequiredPermissions({ permissions: ['a'] }), ['a']);
  assert.deepEqual(stepRequiredPermissions({}), []);
});

test('权限状态来源适配对象、Map、Set、布尔与权限工厂实例', () => {
  assert.equal(permissionStatusOf({ camera: 'granted' }, 'camera'), 'granted');
  assert.equal(permissionStatusOf({ camera: 'denied' }, 'camera'), 'denied');
  assert.equal(permissionStatusOf({ camera: false }, 'camera'), 'denied');
  assert.equal(permissionStatusOf({ camera: true }, 'camera'), 'granted');
  assert.equal(permissionStatusOf(new Map([['camera', 'blocked']]), 'camera'), 'blocked');
  assert.equal(permissionStatusOf(new Set(['camera']), 'camera'), 'granted');
  assert.equal(permissionStatusOf(new Set(), 'camera'), 'unknown');
  assert.equal(permissionStatusOf(true, 'camera'), 'granted');
  const perm = createPermission();
  perm.request('camera', 'no');
  assert.equal(permissionStatusOf(perm, 'camera'), 'denied');
});

test('规划结果：已授予展示、被拒跳过、未知待申请', () => {
  const steps = [
    { id: 'welcome' },
    { id: 'scan', requires: 'camera' },
    { id: 'photo', permission: 'camera' },
    { id: 'done' },
  ];
  const plan = planGuideSteps(steps, { camera: 'denied' });
  assert.equal(plan[0].action, 'show');
  assert.equal(plan[1].action, 'skip_permission');
  assert.equal(plan[1].accessible, false);
  assert.equal(plan[2].action, 'skip_permission');
  assert.equal(plan[3].action, 'show');

  const granted = planGuideSteps(steps, { camera: 'granted' });
  assert.equal(granted[1].action, 'show');

  const fresh = planGuideSteps(steps, {});
  assert.equal(fresh[1].action, 'request_permission');
});

test('nextAccessibleIndex 跨过被权限挡住的步骤', () => {
  const steps = [{ id: 'a' }, { id: 'b', requires: 'camera' }, { id: 'c', requires: 'camera' }, { id: 'd' }];
  assert.equal(nextAccessibleIndex(steps, 0, { camera: 'denied' }), 3);
  assert.equal(nextAccessibleIndex(steps, 3, { camera: 'denied' }), 4);
  const allBlocked = [{ id: 'a', requires: 'camera' }, { id: 'b', requires: 'camera' }];
  assert.equal(nextAccessibleIndex(allBlocked, -1, { camera: 'denied' }), 2);
});

test('与 permission 模块的状态机联动规划', () => {
  const perm = createPermission();
  perm.request('camera', 'no');   // unknown -> denied
  perm.denyTwice('camera');        // denied -> blocked
  const plan = planGuideSteps([{ id: 'scan', requires: 'camera' }, { id: 'ok' }], perm);
  assert.equal(plan[0].action, 'skip_permission');
  assert.equal(plan[0].perms[0].status, 'blocked');
  assert.equal(plan[1].action, 'show');
});

test('控制器走查：权限被拒后自动跳过依赖步骤并能完成', async () => {
  const steps = [
    { id: 'a', title: 'A' },
    { id: 'ask', title: 'Ask', requires: 'camera' },
    { id: 'b', title: 'B', requires: 'camera' },
    { id: 'c', title: 'C' },
  ];
  const ob = createOnboard({ currentVersion: '2.0.0', permissions: { camera: 'denied' }, catalog: { basic: steps, whatsnew: steps } });
  ob.launch();
  assert.equal(ob.session.step.id, 'a');

  const s1 = await ob.next();
  assert.equal(s1.index, 3);
  assert.equal(s1.step.id, 'c');
  assert.deepEqual(s1.permSkipped, ['camera']);

  const done = await ob.next();
  assert.equal(done.done, true);
  assert.equal(done.skipped, false);
  assert.equal(done.record.completedVersion, '2.0.0');
  assert.equal(ob.session, null);
});

test('控制器走查：申请被拒后继续跳过，申请通过则停在该步', async () => {
  const steps = [{ id: 'a' }, { id: 'cam', requires: 'camera' }, { id: 'after' }];

  const denied = createOnboard({
    currentVersion: '2.0.0',
    permissions: {},
    catalog: { basic: steps, whatsnew: steps },
    requestPermission: async () => 'denied',
  });
  denied.start('basic', { index: 0 });
  const sDenied = await denied.next();
  assert.equal(sDenied.index, 2);
  assert.equal(sDenied.step.id, 'after');

  const granted = createOnboard({
    currentVersion: '2.0.0',
    permissions: {},
    catalog: { basic: steps, whatsnew: steps },
    requestPermission: async () => 'granted',
  });
  granted.start('basic', { index: 0 });
  const sGranted = await granted.next();
  assert.equal(sGranted.index, 1);
  assert.equal(sGranted.step.id, 'cam');
  const sAfter = await granted.next();
  assert.equal(sAfter.index, 2);
  const finished = await granted.next();
  assert.equal(finished.done, true);
});

test('applyPermissionAnswer 回写普通对象状态', () => {
  const next = applyPermissionAnswer({ camera: 'unknown' }, 'camera', 'denied');
  assert.equal(next.camera, 'denied');
});

// ---------------------------------------------------------------------------
// 确定性：同一份本地记录重放两次必须得到同样判断
// ---------------------------------------------------------------------------

test('决策对相同记录与上下文重放结果逐字段一致', () => {
  const cases = [
    [null, { currentVersion: '2.0.0', installedAt: OLD_INSTALL, releaseAt: RELEASE }],
    [null, { currentVersion: '2.0.0', installedAt: NEW_INSTALL, releaseAt: RELEASE }],
    [{ completedVersion: '1.0.0' }, { currentVersion: '2.0.0' }],
    [{ completedVersion: '1.0.0' }, { currentVersion: '1.2', majorOnly: true }],
    [markSkipped(null, '2.0.0', { now: 1 }), { currentVersion: '2.0.0' }],
    [{ lastIndex: 3, startedAt: 10, guideKind: 'basic' }, { currentVersion: '1.5.0' }],
    [{ completedVersion: '2.0.0' }, { currentVersion: '2.0.0' }],
  ];
  for (const [record, ctx] of cases) {
    const first = decideGuide(record, ctx);
    const second = decideGuide(record, ctx);
    assert.deepEqual(first, second);
    const replayed = decideGuide(JSON.parse(JSON.stringify(record ?? null)), ctx);
    assert.deepEqual(first, replayed);
  }
});

test('合并结果同样可重放', () => {
  const a = { completedVersion: '1.9.0', completedAt: 1 };
  const b = markSkipped(null, '2.0.0', { now: 2 });
  assert.deepEqual(mergeRecords(a, b), mergeRecords(a, b));
});

// ---------------------------------------------------------------------------
// 控制器与会话恢复、设置重入
// ---------------------------------------------------------------------------

test('启动按分流结果开启对应类型的会话', () => {
  const upgrade = createOnboard({ currentVersion: '2.0.0' });
  const r1 = upgrade.launch({ installedAt: OLD_INSTALL, releaseAt: RELEASE });
  assert.equal(r1.session.kind, GUIDE_WHATSNEW);
  assert.equal(r1.session.total, WHATS_NEW_STEPS.length);

  const fresh = createOnboard({ currentVersion: '2.0.0' });
  const r2 = fresh.launch({ installedAt: NEW_INSTALL, releaseAt: RELEASE });
  assert.equal(r2.session.kind, GUIDE_BASIC);
  assert.equal(r2.session.total, BASIC_GUIDE_STEPS.length);
});

test('已跳过的记录启动时不会自动开会话，但设置重入可以', () => {
  const ob = createOnboard({ currentVersion: '2.0.0', initialRecord: markSkipped(null, '2.0.0', { now: 1 }) });
  const launched = ob.launch();
  assert.equal(launched.decision.show, false);
  assert.equal(ob.session, null);
  const reopened = ob.reopen();
  assert.equal(reopened.active, true);
  assert.equal(reopened.index, 0);
});

test('返回上一步在第一步不越界', () => {
  const ob = createOnboard({ currentVersion: '2.0.0' });
  ob.start('basic', { index: 0 });
  assert.equal(ob.back().index, 0);
});

test('位置写入存储，新控制器从上次位置恢复', async () => {
  const store = {
    data: null,
    load() { return this.data ? JSON.parse(this.data) : null; },
    save(r) { this.data = JSON.stringify(r); },
  };
  const first = createOnboard({ currentVersion: '2.0.0', storage: store, now: () => 10 });
  first.launch();
  await first.next(); // 走到 core（index 1）
  await first.next(); // 走到 permissions（index 2，无申请钩子则停在该步）
  assert.equal(first.session.index, 2);

  const second = createOnboard({ currentVersion: '2.0.0', storage: store, now: () => 11 });
  const launched = second.launch();
  assert.equal(launched.decision.reason, 'resume');
  assert.equal(second.session.index, 2);
});

test('完成后设置里仍可手动重看', () => {
  const ob = createOnboard({ currentVersion: '2.0.0' });
  ob.start('basic');
  ob.complete();
  assert.equal(ob.evaluate().show, false);
  const again = ob.reopen(GUIDE_BASIC);
  assert.equal(again.active, true);
  assert.equal(again.kind, GUIDE_BASIC);
});
