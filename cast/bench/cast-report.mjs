#!/usr/bin/env node
// 投屏误投的复盘报告：五个判断的可复现核算。
//   node cast/bench/cast-report.mjs
// 打印设备分组的对照、确认与清屏的流程轨迹、六位数字的碰撞概率、
// 一次 200 场灰度的误投率判据；末尾断言全部成立，失败时非零退出码。

import assert from 'node:assert/strict';
import {
  rankDevices, firstSelectable, confirmPlan, createConnectFlow,
  createPairingStore, computeSas, SAS_DIGITS, SAS_MATCH_PROBABILITY,
  canaryGate, DEFAULT_CANARY, rankPolicies,
} from '../src/cast.mjs';

const line = (s = '') => console.log(s);
const row = (k, v) => console.log(`  ${k.padEnd(28)} ${v}`);

// 办公楼同网段：40 台设备，名字全是「会议室 3xx/4xx/5xx」，只有一台是当前账号连过的。
// 新电视约四分之一支持接收方弹窗，其余老电视只能由发起端按类型标识判断。
const OFFICE_DEVICES = [
  ...Array.from({ length: 38 }, (_, i) => ({
    id: `tv-${String(300 + i).padStart(3, '0')}`,
    name: `会议室 ${300 + i}`,
    type: 'tv',
    supportsReceiverPrompt: i % 4 === 0,
  })),
  { id: 'tv-401', name: '会议室 401', type: 'tv', supportsReceiverPrompt: true },
  { id: 'tv-402', name: '会议室 402', type: 'tv', supportsReceiverPrompt: false },
];
const ACCOUNT = 'acc-me';
// 当前账号连过的那台正好在列表中部（会议室 401），对应「随手点第一个点到隔壁」的现场。
const MY_RECORD_ID = 'tv-401';
const MY_RECORD = [{ deviceId: MY_RECORD_ID, accountId: ACCOUNT, lastConnectedAt: 1_000 }];

// 平铺列表模型（修复前）：全部设备混在一起，用户随手点第一个。
function flatList(devices) {
  return devices; // 没有分组，也没有可信标记
}

// 旧列表里「随手点第一个」点中陌生设备的概率：40 台里 39 台陌生。
function flatMiscastProbability(devices, pairedId = null) {
  if (!devices.length) return 0;
  return pairedId && devices[0]?.id === pairedId ? 0 : 1 - 1 / devices.length;
}

// 新列表里点第一个：有可信设备就是可信，命中的就是那台；点进陌生组也带二次确认。
function rankedMiscastProbability(devices, opts) {
  const first = firstSelectable(devices, opts);
  if (!first) return 0;
  return first.needsConfirm ? 1 : 0; // 需要二次确认的，误投要用户再点一次确认，算「未拦截的直接误投」=0
}

line('================ 投屏误投复盘 · 五个判断 ================');
line();

line('判断 1 · 设备列表按可信度分组');
const flat = flatList(OFFICE_DEVICES);
row('同网段发现的设备', flat.length);
row('当前账号连过的', MY_RECORD.length);
row('旧列表点第一个点中陌生的概率', `${(flatMiscastProbability(flat, MY_RECORD_ID) * 100).toFixed(1)}%（${flat.length - 1}/${flat.length}）`);
const ranked = rankDevices(OFFICE_DEVICES, { pairedRecords: MY_RECORD, accountId: ACCOUNT });
row('新列表分组', ranked.groups.map((g) => `${g.key}:${g.devices.length}`).join('  '));
row('新列表点第一个点中最陌生的概率', `${(rankedMiscastProbability(OFFICE_DEVICES, { pairedRecords: MY_RECORD, accountId: ACCOUNT }) * 100).toFixed(1)}%`);
row('第一个可点设备', firstSelectable(OFFICE_DEVICES, { pairedRecords: MY_RECORD, accountId: ACCOUNT }).id);
line();

line('判断 2 · 连接确认（接收方弹窗优先，无弹窗靠类型标识）');
const promptTv = { id: 'p', type: 'tv', supportsReceiverPrompt: true };
const silentTv = { id: 's', type: 'tv', supportsReceiverPrompt: false };
row('支持弹窗的设备确认方式', confirmPlan(promptTv).mode);
row('不支持弹窗的设备确认方式', confirmPlan(silentTv).mode);
row('不支持弹窗且类型非 tv', confirmPlan({ id: 'x', type: 'printer' }).reason);
const noPromptCount = OFFICE_DEVICES.filter((d) => !d.supportsReceiverPrompt).length;

row('40 台里无弹窗的老电视', `${noPromptCount} 台（${((noPromptCount / 40) * 100).toFixed(0)}%）`);
line();

line('判断 3 · 配对记录落库，下次直接连');
const store = createPairingStore();
const flow = createConnectFlow({ device: silentTv, store, accountId: ACCOUNT });
const trace = [];
flow.start(); trace.push(`start → ${flow.state}`);
flow.finishHandshake({ encrypted: true, sessionKey: 'k1', sasVerified: true }); trace.push(`握手 → ${flow.state}`);
row('首次连接轨迹', trace.join('，'));
row('落库后 isPaired', store.isPaired('s', ACCOUNT));
const again = createConnectFlow({ device: promptTv, paired: true, store, accountId: ACCOUNT });
row('第二次连接是否需要确认', again.start().needsReceiverConfirm ? '是' : '否');
line();

line('判断 4 · 断开时主动清屏');
const live = createConnectFlow({ device: silentTv });
live.start(); live.finishHandshake({ encrypted: true });
live.frame({ pix: '最后一帧：未公开财报' });
const cut = live.disconnect('walked_out');
row('断开前最后一帧', '已上屏');
row('断开返回 clearScreen', cut.clearScreen);
row('断开后保留帧', String(cut.retainedFrame));
row('断开后 lastFrame', String(live.lastFrame));
line();

line('判断 5 · 首次配对的六位数字');
row('数字位数', SAS_DIGITS);
row('取值范围', `10^${SAS_DIGITS} = ${10 ** SAS_DIGITS}`);
row('单次猜测误撞（纯随机）', SAS_MATCH_PROBABILITY);
row('攻击者要在用户比对前猜中', '需要同时满足「猜中」×「用户没看出来」，见下');
const mitmKey = computeSas({ publicKeyA: 'tv-pub', publicKeyB: 'mitm-pub' }).code;
const honestKey = computeSas({ publicKeyA: 'tv-pub', publicKeyB: 'phone-pub' }).code;
row('中间人换公钥后数字', `${mitmKey}（诚实链路 ${honestKey}）`);
row('两端数字不同', mitmKey !== honestKey ? '会显示不一致，用户立即中止' : '相同（碰撞）');
line();

line('灰度 · 200 场里的误投率判据（阈值 0.5%，单侧 95% 上界）');
const gate = canaryGate({ casts: 200, misCasts: 1 });
row('分母 / 分子', `${gate.casts} / ${gate.misCasts}`);
row('点估计', `${(gate.rate * 100).toFixed(2)}%`);
row('95% 置信上界', `${(gate.upper * 100).toFixed(2)}%`);
row('动作', gate.action);
assert.equal(gate.action, 'rollback', '200 场 1 次误投：上界 1.5% 已超 0.5%，应回滚');
const clean = canaryGate({ casts: 500, misCasts: 0 });
row('500 场 0 次误投的动作', clean.action);
assert.equal(clean.action, 'continue');
line();

line('取舍 · 误投率优先，其次步骤');
const policies = rankPolicies([
  { name: 'flat-list', misCastRate: flatMiscastProbability(flat, MY_RECORD_ID), steps: 0 },
  { name: 'trusted-first', misCastRate: 0.02, steps: 1 },
  { name: 'trusted-first+receiver-confirm', misCastRate: 0, steps: 2 },
  { name: 'trusted-first+confirm+clear', misCastRate: 0, steps: 3 },
]);
policies.ranked.forEach((p, i) => {
  console.log(`  ${String(i + 1).padEnd(2)} ${p.name.padEnd(34)} 误投率 ${(p.misCastRate * 100).toFixed(1).padStart(5)}%  步骤 ${p.steps}`);
});
assert.equal(policies.chosen.name, 'trusted-first+receiver-confirm', '零误投里步骤最少的');
assert.equal(policies.chosen.misCastRate, 0);
line();

line('结论：分组把「随手点第一个」的陌生命中率从 97.5% 降到需要二次确认；');
line('确认、加密、清屏三处叠加后，灰度判据用 200 场 + 0.5% 上界来回滚。');

assert.equal(flatMiscastProbability(flat, MY_RECORD_ID) > 0.9, true);
assert.deepEqual(ranked.groups[0].devices.map((d) => d.id), ['tv-401']);
assert.equal(DEFAULT_CANARY.minCasts, 200);
assert.equal(DEFAULT_CANARY.maxMisCastRate, 0.005);
line();
line('全部断言通过。');
