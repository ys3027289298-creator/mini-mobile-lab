
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeScan, transition, pickProfile, retryPlan,
  CASTABLE_TYPES, pairingRecordFor, deviceTrust, rankDevices, firstSelectable,
  receiverConfirmPlan, initiatorTypeCheck, confirmPlan,
  createPairingStore, FLOW_STATES, createConnectFlow,
  createSessionKey, negotiateEncryption, linkAllowsFrame,
  SAS_DIGITS, SAS_MATCH_PROBABILITY, computeSas, verifySas, createSasPairing,
  DEFAULT_CANARY, canaryGate, rankPolicies,
} from '../src/cast.mjs';

// ---- 原有行为（回归） ----
test('设备合并', () => {
  const r = mergeScan([{ id: 'a' }], [{ id: 'a', name: 'TV' }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].name, 'TV');
});
test('新设备追加', () => {
  assert.equal(mergeScan([{ id: 'a' }], [{ id: 'b' }]).length, 2);
});
test('重复发现计数', () => {
  assert.equal(mergeScan([{ id: 'a' }], [{ id: 'a' }])[0].seen, 2);
});
test('合法状态迁移', () => {
  assert.equal(transition('searching', 'connecting').ok, true);
});
test('非法状态迁移', () => {
  assert.equal(transition('idle', 'connected').ok, false);
});
test('连接失败回 idle', () => {
  assert.equal(transition('connecting', 'idle').ok, true);
});
test('高带宽选 4k', () => {
  assert.equal(pickProfile(30).name, '4k');
});
test('中等带宽选 1080p', () => {
  assert.equal(pickProfile(10).name, '1080p');
});
test('低带宽选 480p', () => {
  assert.equal(pickProfile(2).name, '480p');
});
test('极低带宽给最低档', () => {
  assert.equal(pickProfile(0.1).name, 'lowest');
});
test('重连退避递增', () => {
  assert.ok(retryPlan(2).delayMs > retryPlan(0).delayMs);
});
test('超过次数放弃', () => {
  assert.equal(retryPlan(5).giveUp, true);
});

// ---- 设备发现：可信度分组 ----
const officeDevices = [
  { id: 'tv-301', name: '会议室 301', type: 'tv', seen: 1 },
  { id: 'tv-302', name: '会议室 302', type: 'tv', seen: 1 },
  { id: 'tv-401', name: '会议室 401', type: 'tv', seen: 1 },
  { id: 'tv-402', name: '会议室 402', type: 'tv', seen: 1 },
  { id: 'tv-501', name: '会议室 501', type: 'tv', seen: 1 },
];
const myAccount = 'acc-me';
const records = [{ deviceId: 'tv-401', accountId: myAccount, lastConnectedAt: 100 }];

test('连过的设备判为可信', () => {
  const t = deviceTrust(officeDevices[2], { pairedRecords: records, accountId: myAccount });
  assert.equal(t.level, 'trusted');
  assert.equal(t.needsConfirm, false);
});
test('没连过的设备判为陌生且要二次确认', () => {
  const t = deviceTrust(officeDevices[0], { pairedRecords: records, accountId: myAccount });
  assert.equal(t.level, 'unknown');
  assert.equal(t.needsConfirm, true);
});
test('别的账号连过不算可信', () => {
  const t = deviceTrust(officeDevices[2], {
    pairedRecords: [{ deviceId: 'tv-401', accountId: 'acc-other', lastConnectedAt: 100 }],
    accountId: myAccount,
  });
  assert.equal(t.level, 'unknown');
});
test('可信分组永远排在陌生分组前面', () => {
  const r = rankDevices(officeDevices, { pairedRecords: records, accountId: myAccount });
  assert.deepEqual(r.groups.map((g) => g.key), ['trusted', 'unknown']);
  assert.deepEqual(r.groups[0].devices.map((d) => d.id), ['tv-401']);
});
test('陌生分组标记需要二次确认', () => {
  const r = rankDevices(officeDevices, { pairedRecords: records, accountId: myAccount });
  assert.equal(r.groups[1].needsConfirm, true);
  assert.equal(r.groups[0].needsConfirm, false);
});
test('没有可信设备时列表以陌生分组开头', () => {
  const r = rankDevices(officeDevices, { pairedRecords: [], accountId: myAccount });
  assert.equal(r.groups.length, 1);
  assert.equal(r.groups[0].key, 'unknown');
  assert.equal(r.groups[0].needsConfirm, true);
});
test('多个可信设备按最近连接时间倒序', () => {
  const recs = [
    { deviceId: 'a', accountId: myAccount, lastConnectedAt: 10 },
    { deviceId: 'b', accountId: myAccount, lastConnectedAt: 30 },
    { deviceId: 'c', accountId: myAccount, lastConnectedAt: 20 },
  ];
  const r = rankDevices([{ id: 'a' }, { id: 'b' }, { id: 'c' }], { pairedRecords: recs, accountId: myAccount });
  assert.deepEqual(r.trusted.map((d) => d.id), ['b', 'c', 'a']);
});
test('陌生设备按 id 稳定排序，与发现顺序无关', () => {
  const a = rankDevices([{ id: 'z' }, { id: 'm' }], { pairedRecords: [], accountId: myAccount });
  const b = rankDevices([{ id: 'm' }, { id: 'z' }], { pairedRecords: [], accountId: myAccount });
  assert.deepEqual(a.unknown.map((d) => d.id), b.unknown.map((d) => d.id));
  assert.deepEqual(a.unknown.map((d) => d.id), ['m', 'z']);
});
test('列表第一个可点设备一定是可信的', () => {
  const first = firstSelectable(officeDevices, { pairedRecords: records, accountId: myAccount });
  assert.equal(first.id, 'tv-401');
  assert.equal(first.needsConfirm, false);
});
test('没有可信设备时第一个可点设备带二次确认', () => {
  const first = firstSelectable(officeDevices, { pairedRecords: [], accountId: myAccount });
  assert.equal(first.needsConfirm, true);
});
test('空列表没有可点设备', () => {
  assert.equal(firstSelectable([], { pairedRecords: records, accountId: myAccount }), null);
});
test('同一份设备与记录，两次排序结果一致', () => {
  const args = { pairedRecords: records, accountId: myAccount };
  assert.deepEqual(rankDevices(officeDevices, args).groups, rankDevices(officeDevices, args).groups);
});
test('pairingRecordFor 找不到返回 null', () => {
  assert.equal(pairingRecordFor('nope', { pairedRecords: records, accountId: myAccount }), null);
});
test('可投屏类型标识固定为枚举', () => {
  assert.deepEqual([...CASTABLE_TYPES], ['tv', 'display', 'projector']);
});

// ---- 连接确认 ----
const tvWithPrompt = { id: 'x', type: 'tv', supportsReceiverPrompt: true };
const tvNoPrompt = { id: 'y', type: 'tv', supportsReceiverPrompt: false };
const oddDevice = { id: 'z', type: 'printer' };

test('接收方支持弹窗时由电视端确认', () => {
  const p = receiverConfirmPlan(tvWithPrompt);
  assert.equal(p.mode, 'receiver');
  assert.equal(p.steps, 1);
});
test('接收方不支持弹窗时退回发起端判断', () => {
  assert.equal(receiverConfirmPlan(tvNoPrompt).mode, 'initiator');
});
test('类型标识是 tv 时发起端放行', () => {
  assert.equal(initiatorTypeCheck(tvNoPrompt).ok, true);
});
test('类型标识缺失一律拒绝', () => {
  const c = initiatorTypeCheck({ id: 'q' });
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'missing_type');
});
test('类型标识不是可投屏设备一律拒绝', () => {
  const c = initiatorTypeCheck(oddDevice);
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'not_castable');
});
test('不按名字/厂商判断，只看类型标识', () => {
  const nameSaysTv = { id: 'n', name: '客厅电视', type: '' };
  assert.equal(initiatorTypeCheck(nameSaysTv).ok, false);
});
test('已配对设备跳过确认', () => {
  const p = confirmPlan(tvWithPrompt, { paired: true });
  assert.equal(p.mode, 'none');
  assert.equal(p.steps, 0);
});
test('不支持弹窗且类型不合法时流程被拦', () => {
  assert.equal(confirmPlan(oddDevice).mode, 'blocked');
});

// ---- 连接流程：确认前不显示 ----
test('有接收方弹窗时先进入等待确认', () => {
  const f = createConnectFlow({ device: tvWithPrompt });
  const s = f.start();
  assert.equal(s.state, 'confirming');
  assert.equal(s.needsReceiverConfirm, true);
  assert.equal(s.display, false);
});
test('等待确认期间画面帧不上屏', () => {
  const f = createConnectFlow({ device: tvWithPrompt });
  f.start();
  assert.equal(f.frame({ pix: 1 }).shown, false);
});
test('接收方拒绝则中止且不上屏', () => {
  const f = createConnectFlow({ device: tvWithPrompt });
  f.start();
  const r = f.receiverConfirm(false);
  assert.equal(r.aborted, true);
  assert.equal(f.state, 'idle');
  assert.equal(f.displayActive, false);
  assert.equal(f.frame({ pix: 1 }).shown, false);
});
test('接收方同意后才进入握手，握手完成才上屏', () => {
  const f = createConnectFlow({ device: tvWithPrompt });
  f.start();
  f.receiverConfirm(true);
  assert.equal(f.state, 'handshaking');
  assert.equal(f.displayActive, false);
  assert.equal(f.frame({ pix: 1 }).shown, false);
  f.finishHandshake({ encrypted: true });
  assert.equal(f.state, 'connected');
  assert.equal(f.displayActive, true);
  assert.equal(f.frame({ pix: 1 }).shown, true);
});
test('不支持弹窗的电视直接握手，类型通过才可连', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  assert.equal(f.start().state, 'handshaking');
  assert.equal(f.displayActive, false);
});
test('类型不合法的设备流程在 start 就被拦住', () => {
  const f = createConnectFlow({ device: oddDevice });
  const s = f.start();
  assert.equal(s.ok, false);
  assert.equal(s.blocked, true);
  assert.equal(f.state, 'idle');
});
test('未开始时不能直接上屏', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  assert.equal(f.frame({ pix: 1 }).shown, false);
});
test('握手完成才会写入配对记录', () => {
  const store = createPairingStore();
  const f = createConnectFlow({ device: tvNoPrompt, store, accountId: myAccount });
  f.start();
  f.finishHandshake({ encrypted: true, sessionKey: 'k1', sasVerified: true });
  assert.equal(store.isPaired('y', myAccount), true);
  assert.equal(store.find('y', myAccount).sasVerified, true);
});
test('已配对设备再次连接直接握手，不再弹确认', () => {
  const store = createPairingStore({
    records: [{ deviceId: 'x', accountId: myAccount, lastConnectedAt: 1 }],
  });
  const f = createConnectFlow({ device: tvWithPrompt, paired: true, store, accountId: myAccount });
  const s = f.start();
  assert.equal(s.state, 'handshaking');
  assert.equal(s.needsReceiverConfirm, false);
});
test('流程状态是显式枚举', () => {
  assert.deepEqual([...FLOW_STATES], ['idle', 'confirming', 'handshaking', 'connected']);
});

// ---- 断开：主动清屏，不定格最后一帧 ----
test('断开时主动清屏并丢弃最后一帧', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  f.start();
  f.finishHandshake({ encrypted: true });
  f.frame({ pix: 'secret' });
  assert.deepEqual(f.lastFrame, { pix: 'secret' });
  const r = f.disconnect('walked_away');
  assert.equal(r.clearScreen, true);
  assert.equal(r.retainedFrame, null);
  assert.equal(f.lastFrame, null);
  assert.equal(f.displayActive, false);
});
test('断开后画面帧不再上屏', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  f.start();
  f.finishHandshake({ encrypted: true });
  f.disconnect();
  assert.equal(f.frame({ pix: 1 }).shown, false);
  assert.equal(f.lastFrame, null);
});
test('未连接时断开被拒绝', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  assert.equal(f.disconnect().ok, false);
});
test('每次断开都记一次清屏', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  f.start(); f.finishHandshake({ encrypted: true });
  f.disconnect();
  f.start(); f.finishHandshake({ encrypted: true });
  f.disconnect();
  assert.equal(f.clears, 2);
});

// ---- 配对记录存取 ----
test('保存后能查到', () => {
  const s = createPairingStore();
  assert.equal(s.save({ deviceId: 'd', accountId: 'a' }).ok, true);
  assert.equal(s.isPaired('d', 'a'), true);
});
test('按账号隔离', () => {
  const s = createPairingStore();
  s.save({ deviceId: 'd', accountId: 'a' });
  assert.equal(s.isPaired('d', 'b'), false);
  assert.equal(s.list('b').length, 0);
});
test('重复保存是覆盖不是追加', () => {
  const s = createPairingStore();
  s.save({ deviceId: 'd', accountId: 'a', lastConnectedAt: 1 });
  s.save({ deviceId: 'd', accountId: 'a', lastConnectedAt: 2 });
  assert.equal(s.size, 1);
  assert.equal(s.find('d', 'a').lastConnectedAt, 2);
});
test('缺字段的记录被拒绝', () => {
  assert.equal(createPairingStore().save({ deviceId: 'd' }).ok, false);
});
test('忘记设备后不再配对', () => {
  const s = createPairingStore();
  s.save({ deviceId: 'd', accountId: 'a' });
  assert.equal(s.forget('d', 'a').ok, true);
  assert.equal(s.isPaired('d', 'a'), false);
});
test('忘记不存在的设备返回 false', () => {
  assert.equal(createPairingStore().forget('d', 'a').ok, false);
});
test('持久化适配器收到写入', () => {
  const written = [];
  const s = createPairingStore({ persist: (r) => written.push(r) });
  s.save({ deviceId: 'd', accountId: 'a' });
  assert.equal(written.length, 1);
  assert.equal(written[0].deviceId, 'd');
});

// ---- 加密：协商密钥 ----
test('两端都支持才加密', () => {
  const r = negotiateEncryption({ encrypt: true }, { encrypt: true });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'encrypted');
});
test('一端不支持默认拒绝连接', () => {
  const r = negotiateEncryption({ encrypt: true }, { encrypt: false });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'encryption_unsupported');
});
test('显式选择明文才允许降级', () => {
  const r = negotiateEncryption({ encrypt: false }, { encrypt: false }, { allowPlaintext: true });
  assert.equal(r.mode, 'plaintext');
});
test('首次配对要求比对数字', () => {
  assert.equal(negotiateEncryption({ encrypt: true }, { encrypt: true }).sasRequired, true);
  assert.equal(negotiateEncryption({ encrypt: true, paired: true }, { encrypt: true }).sasRequired, false);
});
test('没有密钥的链路不放行画面', () => {
  assert.equal(linkAllowsFrame({ encrypted: false, keyId: 'k' }).ok, false);
  assert.equal(linkAllowsFrame({ encrypted: true, keyId: null }).ok, false);
  assert.equal(linkAllowsFrame({ encrypted: true, keyId: 'k:1' }).ok, true);
});
test('未比对数字不能生成会话密钥', () => {
  const r = createSessionKey({ deviceId: 'd', accountId: 'a', sasVerified: false });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'sas_unverified');
});
test('比对通过后生成密钥标识，且不含密钥材料', () => {
  const r = createSessionKey({ deviceId: 'd', accountId: 'a', negotiatedAt: 7, sasVerified: true });
  assert.equal(r.ok, true);
  assert.equal(r.keyId, 'k:a:d:7');
  assert.equal(Object.hasOwn(r, 'key'), false);
});

// ---- 防中间人：六位数字 ----
test('比对数字六位', () => {
  assert.equal(SAS_DIGITS, 6);
  assert.equal(computeSas({ publicKeyA: 'A1', publicKeyB: 'B1' }).code.length, 6);
});
test('同一对公钥两端算出同一个数字', () => {
  const a = computeSas({ publicKeyA: 'A1', publicKeyB: 'B1', deviceIdA: 'tv', deviceIdB: 'phone' });
  const b = computeSas({ publicKeyA: 'B1', publicKeyB: 'A1', deviceIdA: 'phone', deviceIdB: 'tv' });
  assert.equal(a.code, b.code);
});
test('公钥被换成中间人的，数字就不同', () => {
  const ok = computeSas({ publicKeyA: 'A1', publicKeyB: 'B1' }).code;
  const mitm = computeSas({ publicKeyA: 'A1', publicKeyB: 'EVIL' }).code;
  assert.notEqual(ok, mitm);
});
test('数字只含十进制字符', () => {
  assert.match(computeSas({ publicKeyA: 'x', publicKeyB: 'y' }).code, /^\d{6}$/);
});
test('碰撞概率由位数定出：六位为百万分之一', () => {
  assert.equal(SAS_MATCH_PROBABILITY, 1e-6);
});
test('数字长度可配，概率跟着位数走', () => {
  const r = computeSas({ publicKeyA: 'x', publicKeyB: 'y' }, { digits: 8 });
  assert.equal(r.code.length, 8);
});
test('两端一致且用户确认才通过', () => {
  assert.equal(verifySas({ codeA: '123456', codeB: '123456', userMatched: true }).ok, true);
});
test('两端不一致不通过，即使点了确认', () => {
  const r = verifySas({ codeA: '123456', codeB: '654321', userMatched: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'mismatch');
});
test('用户没确认不通过', () => {
  assert.equal(verifySas({ codeA: '123456', codeB: '123456', userMatched: false }).reason, 'not_confirmed');
});
test('比对超时作废', () => {
  assert.equal(verifySas({ codeA: '1', codeB: '1', userMatched: true, timedOut: true }).reason, 'timeout');
});
test('配对会话只允许一次有效操作', () => {
  const p = createSasPairing({ codeA: '1', codeB: '1', now: () => 0 });
  assert.equal(p.compare(true).ok, true);
  assert.equal(p.compare(true).reason, 'already_done');
});
test('配对会话超时后不能通过', () => {
  let t = 0;
  const p = createSasPairing({ codeA: '1', codeB: '1', timeoutMs: 1000, now: () => t });
  t = 2000;
  assert.equal(p.compare(true).reason, 'timeout');
});

// ---- 灰度：误投率 ----
test('样本不够只观察', () => {
  const r = canaryGate({ casts: 20, misCasts: 0 });
  assert.equal(r.action, 'hold');
  assert.equal(r.needed, 180);
});
test('样本够且零误投继续放量', () => {
  const r = canaryGate({ casts: 500, misCasts: 0 });
  assert.equal(r.action, 'continue');
});
test('一百次里一次误投超线回滚', () => {
  const r = canaryGate({ casts: 500, misCasts: 1 });
  assert.equal(r.action, 'rollback');
});
test('两百次里一次误投也回滚（零容忍）', () => {
  const r = canaryGate({ casts: 200, misCasts: 1 });
  assert.equal(r.action, 'rollback');
});
test('大样本下少量误投仍在阈值内可继续', () => {
  // 5000 场 2 次误投：点估计 0.04%，上界约 0.07%，远低于 0.5%
  const r = canaryGate({ casts: 5000, misCasts: 2 });
  assert.equal(r.action, 'continue');
});
test('误投数不超过投屏数', () => {
  const r = canaryGate({ casts: 10, misCasts: 99 });
  assert.equal(r.misCasts, 10);
});
test('默认阈值与最小样本固定', () => {
  assert.equal(DEFAULT_CANARY.maxMisCastRate, 0.005);
  assert.equal(DEFAULT_CANARY.minCasts, 200);
});

// ---- 取舍：误投率优先，步骤其次 ----
test('先比误投率', () => {
  const r = rankPolicies([
    { name: 'fast', misCastRate: 0.02, steps: 0 },
    { name: 'strict', misCastRate: 0, steps: 2 },
  ]);
  assert.equal(r.chosen.name, 'strict');
});
test('误投率相同时比步骤更少', () => {
  const r = rankPolicies([
    { name: 'many', misCastRate: 0, steps: 3 },
    { name: 'few', misCastRate: 0, steps: 1 },
  ]);
  assert.equal(r.chosen.name, 'few');
});
test('空策略列表返回 null', () => {
  assert.equal(rankPolicies([]).chosen, null);
});

// ---- 链路加密门：明文不上屏 ----
test('握手未加密时拒绝上屏', () => {
  const f = createConnectFlow({ device: tvNoPrompt });
  f.start();
  const r = f.finishHandshake();
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'plaintext_link');
  assert.equal(f.displayActive, false);
});
test('显式允许明文才可降级上屏', () => {
  const f = createConnectFlow({ device: tvNoPrompt, allowPlaintext: true });
  f.start();
  assert.equal(f.finishHandshake().ok, true);
  assert.equal(f.displayActive, true);
});
test('配合 negotiateEncryption：不支持的设备默认连不上', () => {
  const enc = negotiateEncryption({ encrypt: true }, { encrypt: false });
  assert.equal(enc.ok, false);
  const f = createConnectFlow({ device: tvNoPrompt });
  f.start();
  assert.equal(f.finishHandshake({ encrypted: false }).ok, false);
});

// ---- 配对记录只认「验证过的」 ----
test('库里未验证的配对不够格跳过确认', () => {
  const store = createPairingStore({
    records: [{ deviceId: 'x', accountId: myAccount, lastConnectedAt: 1, sasVerified: false }],
  });
  const f = createConnectFlow({ device: tvWithPrompt, store, accountId: myAccount });
  assert.equal(f.start().needsReceiverConfirm, true);
});
test('库里验证过的配对可跳过确认', () => {
  const store = createPairingStore({
    records: [{ deviceId: 'x', accountId: myAccount, lastConnectedAt: 1, sasVerified: true }],
  });
  const f = createConnectFlow({ device: tvWithPrompt, store, accountId: myAccount });
  assert.equal(f.start().needsReceiverConfirm, false);
});
test('再次握手不会抹掉已存的验证状态', () => {
  const store = createPairingStore({
    records: [{ deviceId: 'y', accountId: myAccount, lastConnectedAt: 1, sasVerified: true, sessionKey: 'k-old' }],
  });
  const f = createConnectFlow({ device: tvNoPrompt, store, accountId: myAccount });
  f.start();
  f.finishHandshake({ encrypted: true });
  const rec = store.find('y', myAccount);
  assert.equal(rec.sasVerified, true);
  assert.equal(rec.sessionKey, 'k-old');
});
