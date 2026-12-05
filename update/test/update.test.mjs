
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  // 既有导出（原有用例保持不变）
  compareVersion, policy, inRollout, verifyPackage,
  // 本轮机制
  DAY_MS, FEATURE_DEADLINE_DAYS, SECURITY_DEADLINE_DAYS, FEATURE_GRACE_MS,
  firstBatchRatio, stableBucket, inRatio, inVersionRollout,
  selectRandomBatch, modelBucketOf, selectModelBatch,
  defaultStages, createRollout,
  publishMarker, rollbackMarker, markerAllowsPackage, createMarker,
  activationDeadline, installPromptDecision, createStagedUpdate,
  CURRENT_API_VERSION, LEGACY_API_COMPAT_VERSIONS,
  supportedApiVersions, apiCompatibility, downcastRequest, handleApiRequest,
  RELEASE_CHANNELS, channelScore, chooseReleaseChannel,
  withinTolerance, updateConclusions, replayBatch, reduceUpdateLifecycle,
} from '../src/update.mjs';

test('版本比较小', () => {
  assert.equal(compareVersion('1.2.3', '1.2.4'), -1);
});
test('版本比较大', () => {
  assert.equal(compareVersion('2.0', '1.9.9'), 1);
});
test('版本相同', () => {
  assert.equal(compareVersion('1.0', '1.0.0'), 0);
});

test('已是最新', () => {
  assert.equal(policy({ current: '1.0', latest: '1.0', minSupported: '0.9' }).action, 'none');
});
test('低于最低支持强制更新', () => {
  assert.equal(policy({ current: '0.8', latest: '1.0', minSupported: '0.9' }).action, 'force');
});
test('可选更新', () => {
  assert.equal(policy({ current: '0.9', latest: '1.0', minSupported: '0.9' }).action, 'optional');
});

test('灰度 0 不命中', () => {
  assert.equal(inRollout('d1', 0), false);
});
test('灰度 100 全命中', () => {
  assert.equal(inRollout('d1', 100), true);
});
test('同设备结果稳定', () => {
  assert.equal(inRollout('dev-42', 50), inRollout('dev-42', 50));
});

test('包校验通过', () => {
  assert.equal(verifyPackage({ size: 10, expectedSize: 10, digest: 'a', expectedDigest: 'a' }).ok, true);
});
test('大小不符', () => {
  assert.ok(verifyPackage({ size: 9, expectedSize: 10, digest: 'a', expectedDigest: 'a' }).issues.includes('size_mismatch'));
});
test('摘要不符', () => {
  assert.ok(verifyPackage({ size: 10, expectedSize: 10, digest: 'b', expectedDigest: 'a' }).issues.includes('digest_mismatch'));
});

// ============================================================================
// 事故复盘机制：公式定首批比例、随机分桶、下载/安装分离 + 标记撤回、
// 强制生效期限、接口双向兼容、渠道对照、两成容差、确定性重放。
// ============================================================================

const VALID_PKG = { size: 10, expectedSize: 10, digest: 'a', expectedDigest: 'a' };
const T0 = new Date(2026, 0, 1, 9, 0, 0).getTime(); // 本地时区 2026-01-01 09:00

// ---- 三个数之一：首批比例 = 可容忍的故障用户数 / 日活 ----

test('首批比例按公式：1000 / 1000000 = 0.001', () => {
  assert.equal(firstBatchRatio({ tolerableFailedUsers: 1000, dau: 1_000_000 }), 0.001);
});
test('公式另一个画像：5000 / 100000 = 5%', () => {
  assert.equal(firstBatchRatio({ tolerableFailedUsers: 5000, dau: 100_000 }), 0.05);
});
test('可容忍故障数超过日活时比例夹到 1', () => {
  assert.equal(firstBatchRatio({ tolerableFailedUsers: 2_000_000, dau: 1_000_000 }), 1);
});
test('日活非法返回 null', () => {
  assert.equal(firstBatchRatio({ tolerableFailedUsers: 10, dau: 0 }), null);
  assert.equal(firstBatchRatio({ tolerableFailedUsers: 10, dau: -1 }), null);
  assert.equal(firstBatchRatio({ tolerableFailedUsers: 10, dau: NaN }), null);
});
test('可容忍数缺失或为负返回 null', () => {
  assert.equal(firstBatchRatio({ dau: 100 }), null);
  assert.equal(firstBatchRatio({ tolerableFailedUsers: -1, dau: 100 }), null);
});
test('公式比例驱动分桶：大样本实测命中率在两成误差内', () => {
  const ratio = firstBatchRatio({ tolerableFailedUsers: 5000, dau: 100_000 });
  const users = Array.from({ length: 20000 }, (_, i) => `u${i}`);
  const hit = selectRandomBatch(users, ratio, { version: '2.0.0' }).length;
  assert.ok(withinTolerance(hit / users.length, 0.05), `hitRate=${hit / users.length}`);
});

// ---- 随机分桶：稳定、有界、版本盐 ----

test('稳定桶同一 key 恒定且在范围内', () => {
  const a = stableBucket('user-42');
  const b = stableBucket('user-42');
  assert.equal(a, b);
  assert.ok(a >= 0 && a < 10000);
});
test('非法桶数返回 null', () => {
  assert.equal(stableBucket('u', { buckets: 0 }), null);
  assert.equal(stableBucket('u', { buckets: 1.5 }), null);
});
test('inRatio 边界：0/负不命中，1/大于 1 全命中', () => {
  assert.equal(inRatio('anyone', 0), false);
  assert.equal(inRatio('anyone', -0.1), false);
  assert.equal(inRatio('anyone', 1), true);
  assert.equal(inRatio('anyone', 1.2), true);
});
test('对象风格灰度与比例口径一致', () => {
  assert.equal(
    inVersionRollout('u1', { version: 'v', percent: 5 }),
    inRatio('u1', 0.05, { version: 'v' }),
  );
});
test('同一用户同版本重放两次分组相同', () => {
  const run = () => ['u1', 'u2', 'u3', 'u4', 'u5'].map((u) => inVersionRollout(u, { version: '2.0.0', percent: 5 }));
  assert.deepEqual(run(), run());
});
test('不同版本用版本盐重新洗牌', () => {
  const users = Array.from({ length: 500 }, (_, i) => `u${i}`);
  const a = users.filter((u) => inVersionRollout(u, { version: '2.0.0', percent: 5 }));
  const b = users.filter((u) => inVersionRollout(u, { version: '2.0.1', percent: 5 }));
  assert.ok(a.length > 0 && b.length > 0);
  assert.notDeepEqual(a, b);
});

// ---- 反例：按型号分桶影响集中；按用户随机分桶则各型号比例一致 ----

test('随机分批下每个型号的命中比例都约等于批次比例', () => {
  const users = [
    ...Array.from({ length: 9000 }, (_, i) => ({ id: `a${i}`, model: 'Model-A' })),
    ...Array.from({ length: 5000 }, (_, i) => ({ id: `b${i}`, model: 'Model-B-X1' })),
  ];
  const ratio = 0.1;
  const batch = new Set(selectRandomBatch(users, ratio, { version: '2.0.0' }));
  const aHit = users.filter((u) => u.model === 'Model-A' && batch.has(u.id)).length;
  const bHit = users.filter((u) => u.model === 'Model-B-X1' && batch.has(u.id)).length;
  assert.ok(withinTolerance(aHit / 9000, ratio), `A rate=${aHit / 9000}`);
  assert.ok(withinTolerance(bHit / 5000, ratio), `B rate=${bHit / 5000}`);
});
test('型号分桶反例：被选中的型号整型号 100% 进首批，影响集中', () => {
  // 找一个桶号 < 10 的稀有型号，让 10% 的型号桶策略恰好覆盖它
  let rareModel = null;
  for (let i = 0; i < 300 && !rareModel; i++) {
    const m = `Rare-Model-${i}`;
    if (modelBucketOf(m) < 10) rareModel = m;
  }
  assert.ok(rareModel, '应能找到低桶号型号');
  const RARE = 5000;
  const users = [
    ...Array.from({ length: 9000 }, (_, i) => ({ id: `a${i}`, model: 'Model-A' })),
    ...Array.from({ length: RARE }, (_, i) => ({ id: `b${i}`, model: rareModel })),
  ];
  // 型号桶策略 10%：稀有型号整型号进入首批
  const modelBatch = selectModelBatch(users, 10);
  const bAffected = modelBatch.filter((id) => id.startsWith('b')).length;
  assert.equal(bAffected, RARE); // 该型号全部用户一次性受影响
  // 同样 10% 量级的用户随机桶策略：该型号只受约 10%，两成容差内
  const randomBatch = new Set(selectRandomBatch(users, 0.1, { version: '2.0.0' }));
  const bRandom = [...randomBatch].filter((id) => id.startsWith('b')).length;
  assert.ok(withinTolerance(bRandom / RARE, 0.1), `random B rate=${bRandom / RARE}`);
  assert.ok(bRandom < RARE * 0.25);
});

// ---- 分批控制器：公式首批 + 逐档放量 + 暂停/撤回 ----

test('缺版本拒绝创建灰度', () => {
  assert.throws(() => createRollout({}), /version/);
});
test('首批比例直接取公式结果并接入控制器', () => {
  const ratio = firstBatchRatio({ tolerableFailedUsers: 1000, dau: 1_000_000 });
  const r = createRollout({ version: '2.1.0', firstRatio: ratio });
  assert.equal(r.ratio, 0.001);
  assert.ok(Math.abs(r.percent - 0.1) < 1e-12);
  assert.equal(r.stages[0], 0.001);
  assert.equal(r.offers('dev-42'), r.offers('dev-42'));
});
test('默认档位单调递增且末档为全量', () => {
  const s = defaultStages(0.001);
  for (let i = 1; i < s.length; i++) assert.ok(s[i] > s[i - 1]);
  assert.equal(s[0], 0.001);
  assert.equal(s[s.length - 1], 1);
});
test('放量逐档上升，到顶不再变化', () => {
  const r = createRollout({ version: '2.0.0', stages: [0.01, 0.25, 0.5, 1] });
  assert.equal(r.ratio, 0.01);
  assert.equal(r.advance(), 0.25);
  assert.equal(r.advance(), 0.5);
  assert.equal(r.advance(), 1);
  assert.equal(r.advance(), 1);
});
test('暂停后停在当前比例且不能放量', () => {
  const r = createRollout({ version: '2.0.0', stages: [0.05, 0.25, 1] });
  assert.equal(r.pause(), true);
  assert.equal(r.status, 'paused');
  assert.equal(r.advance(), null);
  assert.equal(r.ratio, 0.05);
  assert.equal(r.offers('u1'), r.offers('u1'));
});
test('暂停后恢复可继续放量', () => {
  const r = createRollout({ version: '2.0.0', stages: [0.05, 0.25, 1] });
  r.pause();
  assert.equal(r.resume(), true);
  assert.equal(r.advance(), 0.25);
});
test('撤回后无人收到且比例归零，不能再放量或恢复', () => {
  const r = createRollout({ version: '2.0.0', stages: [0.05, 0.25, 1] });
  assert.equal(r.abort(), true);
  assert.equal(r.status, 'aborted');
  assert.equal(r.ratio, 0);
  assert.equal(r.offers('anyone'), false);
  assert.equal(r.advance(), null);
  assert.equal(r.resume(), false);
  assert.equal(r.abort(), false);
});

// ---- 服务端版本标记：撤回就是把标记改回去 ----

test('发布标记为 released 且未撤回', () => {
  const m = publishMarker({ version: '2.0.0', at: 1 });
  assert.equal(m.status, 'released');
  assert.equal(m.withdrawn, false);
  assert.equal(markerAllowsPackage(m, '2.0.0'), true);
  assert.ok(createMarker({ version: 'x' }).version === 'x');
});
test('撤回把标记改回旧版本并置 withdrawn', () => {
  const m = publishMarker({ version: '2.0.0' });
  const back = rollbackMarker(m, { to: '1.9.0', at: 10 });
  assert.equal(back.version, '1.9.0');
  assert.equal(back.previousVersion, '2.0.0');
  assert.equal(back.status, 'rolled_back');
  assert.equal(back.withdrawn, true);
  assert.equal(markerAllowsPackage(back, '2.0.0'), false); // 已下载的新包不再放行
  assert.equal(markerAllowsPackage(back, '1.9.0'), false);  // 撤回态任何包都不放行
});
test('撤回不修改原标记，便于重放与审计', () => {
  const m = publishMarker({ version: '2.0.0' });
  rollbackMarker(m, { to: '1.9.0' });
  assert.equal(m.version, '2.0.0');
  assert.equal(m.withdrawn, false);
});
test('无标记或版本不匹配不放行', () => {
  assert.equal(markerAllowsPackage(null, '2.0.0'), false);
  assert.equal(markerAllowsPackage({ status: 'released', withdrawn: false, version: '1.0' }, '2.0.0'), false);
});
test('rollbackMarker 缺标记抛错', () => {
  assert.throws(() => rollbackMarker(null), /marker/);
});

// ---- 下载/安装分离：下载完不立刻装；冷启动核对标记；撤回丢弃暂存包 ----

test('下载校验失败不进入暂存', () => {
  const d = createStagedUpdate({ version: '2.0.0', now: () => 0 });
  const r = d.completeDownload({ size: 1, expectedSize: 10, digest: 'a', expectedDigest: 'a' });
  assert.equal(r.ok, false);
  assert.ok(r.issues.includes('size_mismatch'));
  assert.equal(d.state, 'idle');
});
test('下载成功进入 staged 且明确不立即提示安装', () => {
  const d = createStagedUpdate({ version: '2.0.0', now: () => T0 });
  const r = d.completeDownload(VALID_PKG, T0);
  assert.equal(r.ok, true);
  assert.equal(d.state, 'staged');
  assert.equal(r.promptInstall, false);
  assert.equal(d.info().hasPackage, true);
  assert.equal(installPromptDecision({ phase: 'downloaded' }).prompt, false);
  assert.equal(installPromptDecision({ phase: 'downloaded' }).reason, 'deferred_until_next_cold_start');
});
test('冷启动标记有效：先安装，再一次冷启动激活', () => {
  const d = createStagedUpdate({ version: '2.0.0', now: () => T0 });
  d.completeDownload(VALID_PKG, T0);
  const m = publishMarker({ version: '2.0.0', at: T0 + 1000 });
  const first = d.onColdStart(m, T0 + 1000);
  assert.equal(first.action, 'install_staged');
  assert.equal(d.state, 'installed');
  const second = d.onColdStart(m, T0 + 2000);
  assert.deepEqual(second, { action: 'activate', activated: true, version: '2.0.0' });
  assert.equal(d.state, 'active');
  const decision = installPromptDecision({ phase: 'cold_start', state: 'staged', marker: m, version: '2.0.0' });
  assert.equal(decision.prompt, true);
  assert.equal(decision.install, true);
});
test('冷启动发现标记已改回：丢弃暂存包，不安装不提示', () => {
  const d = createStagedUpdate({ version: '2.0.0' });
  d.completeDownload(VALID_PKG, T0);
  const rolledBack = rollbackMarker(publishMarker({ version: '2.0.0' }), { to: '1.9.0', at: T0 + 5000 });
  const r = d.onColdStart(rolledBack, T0 + 5000);
  assert.equal(r.action, 'discard_staged');
  assert.equal(r.installed, false);
  assert.equal(d.state, 'revoked');
  assert.equal(d.info().hasPackage, false);
  const decision = installPromptDecision({ phase: 'cold_start', state: 'staged', marker: rolledBack, version: '2.0.0' });
  assert.equal(decision.prompt, false);
  assert.equal(decision.install, false);
  assert.equal(decision.reason, 'server_marker_rolled_back');
});
test('冷启动标记指向别的版本也拦截', () => {
  const d = createStagedUpdate({ version: '2.0.0' });
  d.completeDownload(VALID_PKG, T0);
  assert.equal(d.onColdStart(publishMarker({ version: '2.0.1' })).action, 'discard_staged');
  assert.equal(d.state, 'revoked');
});
test('staged 期间收到撤回推送可直接 revoke', () => {
  const d = createStagedUpdate({ version: '2.0.0' });
  d.completeDownload(VALID_PKG, T0);
  assert.deepEqual(d.revoke(), { revoked: true, reason: 'server_marker_rollback' });
  assert.equal(d.state, 'revoked');
  assert.equal(d.onColdStart(publishMarker({ version: '2.0.0' })).action, 'noop');
});
test('已激活版本不能远程撤回：已更新用户回不去，只能等修复版本', () => {
  const d = createStagedUpdate({ version: '2.0.0' });
  d.completeDownload(VALID_PKG, T0);
  const m = publishMarker({ version: '2.0.0' });
  d.onColdStart(m);
  d.onColdStart(m);
  const r = d.revoke();
  assert.equal(r.revoked, false);
  assert.equal(r.reason, 'active');
  assert.equal(d.state, 'active');
});

// ---- 强制生效期限：安全当天、功能一周；到期强制重启 ----

test('功能类期限 = 就绪时间 + 7 天（一周）', () => {
  assert.equal(FEATURE_DEADLINE_DAYS, 7);
  assert.equal(FEATURE_GRACE_MS, 7 * DAY_MS);
  const t = 1_000_000;
  assert.equal(activationDeadline(t, 'feature'), t + FEATURE_GRACE_MS);
});
test('安全类期限 = 当天本地 23:59:59.999', () => {
  assert.equal(SECURITY_DEADLINE_DAYS, 1);
  const d = new Date(activationDeadline(T0, 'security'));
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 0);
  assert.equal(d.getDate(), 1);
  assert.equal(d.getHours(), 23);
  assert.equal(d.getMinutes(), 59);
  assert.equal(d.getSeconds(), 59);
  assert.equal(d.getMilliseconds(), 999);
});
test('非法就绪时间返回 null', () => {
  assert.equal(activationDeadline(NaN), null);
});
test('未到期不强制生效', () => {
  let t = 1_000_000;
  const d = createStagedUpdate({ version: '2.0.0', severity: 'feature', now: () => t });
  d.completeDownload(VALID_PKG, t);
  assert.equal(d.due(t + FEATURE_GRACE_MS - 1), false);
  const r = d.forceActivate(t + FEATURE_GRACE_MS - 1, publishMarker({ version: '2.0.0' }));
  assert.equal(r.forced, false);
  assert.equal(r.reason, 'not_due');
  assert.equal(d.state, 'staged');
});
test('功能类到期且标记有效：强制重启生效', () => {
  let t = 1_000_000;
  const d = createStagedUpdate({ version: '2.0.0', severity: 'feature', now: () => t });
  d.completeDownload(VALID_PKG, t);
  t += FEATURE_GRACE_MS;
  assert.equal(d.due(t), true);
  const r = d.forceActivate(t, publishMarker({ version: '2.0.0' }));
  assert.deepEqual(r, { forced: true, version: '2.0.0', restart: true });
  assert.equal(d.state, 'active');
});
test('安全类当天 22 点未到期、23:59:59.999 到期', () => {
  const d = createStagedUpdate({ version: '2.0.0', severity: 'security' });
  d.completeDownload(VALID_PKG, T0); // 09:00 就绪，截止当天末
  assert.equal(d.due(new Date(2026, 0, 1, 22, 0, 0).getTime()), false);
  assert.equal(d.due(new Date(2026, 0, 1, 23, 59, 59, 999).getTime()), true);
});
test('到期但服务端已撤回：撤回优先，强制转为丢弃', () => {
  let t = 1_000_000;
  const d = createStagedUpdate({ version: '2.0.0', severity: 'feature', now: () => t });
  d.completeDownload(VALID_PKG, t);
  t += FEATURE_GRACE_MS;
  const back = rollbackMarker(publishMarker({ version: '2.0.0' }), { to: '1.9.0' });
  const r = d.forceActivate(t, back);
  assert.equal(r.forced, false);
  assert.equal(r.reason, 'rolled_back');
  assert.equal(r.discarded, true);
  assert.equal(d.state, 'revoked');
});
test('已撤回状态下强制不生效', () => {
  const d = createStagedUpdate({ version: '2.0.0' });
  d.completeDownload(VALID_PKG, T0);
  d.revoke();
  assert.equal(d.forceActivate(T0 + FEATURE_GRACE_MS).forced, false);
});

// ---- 接口版本兼容：新旧两个方向都要处理，至少兼容一个版本 ----

test('兼容版本数结论为 1，当前接口版本为 v2', () => {
  assert.equal(LEGACY_API_COMPAT_VERSIONS, 1);
  assert.equal(CURRENT_API_VERSION, 2);
  assert.deepEqual(supportedApiVersions(2, 1), [1, 2]);
  assert.deepEqual(supportedApiVersions(3, 1), [2, 3]);
  assert.deepEqual(supportedApiVersions(2, 0), [2]);
});
test('非法版本窗口返回 null', () => {
  assert.equal(supportedApiVersions(0), null);
  assert.equal(supportedApiVersions(2, -1), null);
});
test('同版本协商 match', () => {
  const r = apiCompatibility(2, 2);
  assert.equal(r.compatible, true);
  assert.equal(r.mode, 'match');
  assert.equal(r.negotiated, 2);
});
test('方向一：旧客户端 + 新服务端，v1 请求由兼容层处理', () => {
  const r = apiCompatibility(1, 2);
  assert.equal(r.compatible, true);
  assert.equal(r.mode, 'legacy_client_on_new_server');
  assert.equal(r.negotiated, 1);
});
test('旧得超出一个版本窗口：要求强制更新', () => {
  const r = apiCompatibility(1, 3, { window: 1 });
  assert.equal(r.compatible, false);
  assert.equal(r.mode, 'client_too_old');
  assert.equal(r.minSupported, 2);
  assert.equal(r.action, 'force_update');
});
test('方向二：新客户端 + 旧服务端，协商到旧版本并标记降级', () => {
  const r = apiCompatibility(3, 2);
  assert.equal(r.compatible, true);
  assert.equal(r.mode, 'new_client_on_old_server');
  assert.equal(r.negotiated, 2);
  assert.equal(r.downgradeClient, true);
});
test('坏版本号不兼容', () => {
  assert.equal(apiCompatibility('x', 2).compatible, false);
  assert.equal(apiCompatibility(0, 2).mode, 'bad_version');
});
test('请求降级：剥除旧服务端不认识的新字段', () => {
  const payload = { userId: 'u1', traceId: 't-1', experimentBucket: 'a', rolloutBucket: 7 };
  assert.deepEqual(downcastRequest(payload, 1), { userId: 'u1' });
  assert.deepEqual(downcastRequest(payload, 2), payload);
});
test('统一入口：旧请求原样按 v1 处理', () => {
  const r = handleApiRequest({ apiVersion: 1, payload: { userId: 'u1' } }, 2);
  assert.equal(r.handled, true);
  assert.equal(r.apiVersion, 1);
  assert.deepEqual(r.body, { userId: 'u1' });
});
test('统一入口：新请求打到旧服务端被降级，不含 v3 新字段', () => {
  const r = handleApiRequest(
    { apiVersion: 3, payload: { userId: 'u1', rolloutBucket: 7, deferredInstall: true } },
    2,
  );
  assert.equal(r.handled, true);
  assert.equal(r.apiVersion, 2);
  assert.deepEqual(r.body, { userId: 'u1', rolloutBucket: 7 });
});
test('统一入口：过旧客户端被拦下并要求强制更新', () => {
  const r = handleApiRequest({ apiVersion: 1, payload: {} }, 3, { window: 1 });
  assert.equal(r.handled, false);
  assert.equal(r.action, 'force_update');
});

// ---- 两种发布渠道对照：发布时延 × 权限成本，排序选一个 ----

test('两个渠道都给出两项成本且方向符合叙事', () => {
  assert.equal(RELEASE_CHANNELS.length, 2);
  const store = RELEASE_CHANNELS.find((c) => c.name === 'app-store');
  const inApp = RELEASE_CHANNELS.find((c) => c.name === 'in-app');
  assert.ok(store.latencyHours > inApp.latencyHours);     // 商店审核时延高
  assert.ok(store.permissionCost < inApp.permissionCost); // 自更新安装权限成本高
  assert.ok(inApp.permission.some((p) => p.includes('REQUEST_INSTALL_PACKAGES')));
  const s = channelScore(store);
  const a = channelScore(inApp);
  assert.equal(typeof s.cost, 'number');
  assert.ok(a.cost < s.cost); // 默认紧急权重下自更新成本更低
});
test('紧急止血权重（时延 0.6）下选应用内自更新', () => {
  const r = chooseReleaseChannel();
  assert.equal(r.pick, 'in-app');
  assert.equal(r.ranked[0].name, 'in-app');
  assert.ok(r.ranked[0].cost < r.ranked[1].cost);
});
test('等权时两项总分平局，按字典序选 app-store，排序稳定', () => {
  const r = chooseReleaseChannel(RELEASE_CHANNELS, { latencyWeight: 0.5, permissionWeight: 0.5 });
  assert.equal(r.ranked[0].cost, r.ranked[1].cost);
  assert.equal(r.pick, 'app-store');
});
test('只看权限成本选应用商店', () => {
  assert.equal(chooseReleaseChannel(RELEASE_CHANNELS, { latencyWeight: 0, permissionWeight: 1 }).pick, 'app-store');
});
test('只看发布时延选应用内自更新', () => {
  assert.equal(chooseReleaseChannel(RELEASE_CHANNELS, { latencyWeight: 1, permissionWeight: 0 }).pick, 'in-app');
});
test('自定义渠道平分时字典序稳定', () => {
  const channels = [
    { name: 'zeta', latencyCost: 3, permissionCost: 3 },
    { name: 'alpha', latencyCost: 3, permissionCost: 3 },
  ];
  assert.equal(chooseReleaseChannel(channels).pick, 'alpha');
});
test('空渠道返回 null', () => {
  assert.equal(chooseReleaseChannel([]).pick, null);
});

// ---- 三个结论的两成误差约束 ----

test('withinTolerance 两成边界', () => {
  assert.equal(withinTolerance(340, 312), true);   // 偏差约 9%
  assert.equal(withinTolerance(400, 312), false);  // 偏差约 28%
  assert.equal(withinTolerance(330, 302), true);      // 偏差约 9.3%
  assert.equal(withinTolerance(400, 302), false);
  assert.equal(withinTolerance(20, 0), false);
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(NaN, 1), false);
});
test('三个结论汇总取值正确且都在两成口径内', () => {
  const c = updateConclusions({ tolerableFailedUsers: 5000, dau: 100_000 });
  assert.equal(c.batchRatio, 0.05);
  assert.equal(c.featureDeadlineDays, 7);
  assert.equal(c.securityDeadlineDays, 1);
  assert.equal(c.apiCompatVersions, 1);
  assert.ok(withinTolerance(c.batchRatio, 0.05));
  assert.ok(withinTolerance(c.featureDeadlineDays, 7));
  assert.ok(withinTolerance(c.securityDeadlineDays, 1));
  assert.ok(withinTolerance(c.apiCompatVersions, 1));
});

// ---- 同一批用户重放两次给同样的更新状态 ----

test('replayBatch 两次结果完全一致（多组配置）', () => {
  const users = Array.from({ length: 1000 }, (_, i) => `user-${i}`);
  for (const cfg of [
    { version: '2.0.0', ratio: 0.01 },
    { version: '2.0.0', ratio: 0.05 },
    { version: '2.0.1', ratio: 0.2 },
  ]) {
    const r = replayBatch(users, cfg);
    assert.equal(r.identical, true, JSON.stringify(cfg));
    assert.deepEqual(r.first, r.second);
  }
});

// ---- 更新生命周期事件序列重放 ----

test('happy 路径事件序列重放两次状态完全一致', () => {
  const marker = publishMarker({ version: '2.0.0', at: 1000 });
  const events = [
    { type: 'download', at: 0, package: VALID_PKG },
    { type: 'cold_start', at: 1000, marker },
    { type: 'cold_start', at: 2000, marker },
  ];
  const a = reduceUpdateLifecycle(events, { version: '2.0.0' });
  const b = reduceUpdateLifecycle(events, { version: '2.0.0' });
  assert.deepEqual(a, b);
  assert.equal(a.state, 'active');
  assert.equal(a.steps[1].out.action, 'install_staged');
  assert.equal(a.steps[2].out.action, 'activate');
});
test('撤回路径事件序列重放一致且最终 revoked', () => {
  const marker = rollbackMarker(publishMarker({ version: '2.0.0' }), { to: '1.9.0', at: 5000 });
  const events = [
    { type: 'download', at: 0, package: VALID_PKG },
    { type: 'cold_start', at: 5000, marker },
  ];
  const a = reduceUpdateLifecycle(events);
  const b = reduceUpdateLifecycle(events);
  assert.deepEqual(a, b);
  assert.equal(a.state, 'revoked');
  assert.equal(a.steps[1].out.action, 'discard_staged');
});
test('到期强制路径事件', () => {
  const marker = publishMarker({ version: '2.0.0' });
  const events = [
    { type: 'download', at: 0, package: VALID_PKG },
    { type: 'force', at: FEATURE_GRACE_MS, marker },
  ];
  const r = reduceUpdateLifecycle(events, { version: '2.0.0' });
  assert.equal(r.state, 'active');
  assert.deepEqual(r.steps[1].out, { forced: true, version: '2.0.0', restart: true });
});
test('强制时标记已撤回：事件序列落到 revoked', () => {
  const marker = rollbackMarker(publishMarker({ version: '2.0.0' }), { to: '1.9.0' });
  const events = [
    { type: 'download', at: 0, package: VALID_PKG },
    { type: 'force', at: FEATURE_GRACE_MS, marker },
  ];
  const r = reduceUpdateLifecycle(events);
  assert.equal(r.state, 'revoked');
  assert.equal(r.steps[1].out.reason, 'rolled_back');
});
