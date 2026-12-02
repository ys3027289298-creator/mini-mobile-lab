import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateWorld, CHANNELS, DEFAULT_SIM_PARAMS } from '../src/simulate.mjs';
import { fingerprintKey } from '../src/fingerprint.mjs';
import { stableStringify } from '../src/replay.mjs';

test('同种子两次生成的世界逐字节一致（确定性仿真）', () => {
  const a = generateWorld({ seed: 20261203 });
  const b = generateWorld({ seed: 20261203 });
  assert.equal(stableStringify({ clicks: a.clicks, installs: a.installs, truthLinks: a.truthLinks }),
    stableStringify({ clicks: b.clicks, installs: b.installs, truthLinks: b.truthLinks }));
});

test('不同种子产生不同事件流', () => {
  const a = generateWorld({ seed: 1 });
  const b = generateWorld({ seed: 2 });
  assert.notEqual(stableStringify(a.clicks), stableStringify(b.clicks));
});

test('规模对应事故量级：800 投放安装 + 160 自然量 + 120 只点击', () => {
  const w = generateWorld();
  assert.equal(w.counts.campaignInstalls, 800);
  assert.equal(w.counts.organicInstalls, 160);
  assert.equal(w.counts.clickOnlyUsers, 120);
  assert.equal(w.installs.length, 960);
  assert.ok(w.clicks.length > 1000);
  assert.equal(w.truthLinks.length, 800);
});

test('时间因果：每条真值链路的末次点击不晚于安装，且所有事件在窗口内', () => {
  const w = generateWorld();
  const start = w.window.start;
  const end = w.window.end;
  for (const t of w.truthLinks) {
    assert.ok(t.gapMs >= 0, `负间隔 ${t.installId}: ${t.gapMs}`);
    const install = w.installs.find((i) => i.id === t.installId);
    const click = w.clicks.find((c) => c.id === t.clickId);
    assert.ok(click.ts <= install.ts);
    assert.ok(install.ts >= start && install.ts <= end);
    assert.ok(click.ts >= start && click.ts <= end);
  }
  for (const c of w.clicks) assert.ok(c.ts >= start && c.ts <= end, 'click out of window');
});

test('潜真值渠道都在渠道表内，且末次点击渠道与 truthLink 一致', () => {
  const w = generateWorld();
  const ids = new Set(CHANNELS.map((c) => c.id));
  for (const t of w.truthLinks) {
    assert.ok(ids.has(t.channel));
    const click = w.clicks.find((c) => c.id === t.clickId);
    assert.equal(click.channel, t.channel);
  }
  for (const ins of w.installs.filter((i) => i.population === 'campaign')) {
    assert.ok(ids.has(ins.trueChannel));
  }
  for (const ins of w.installs.filter((i) => i.population === 'organic')) {
    assert.equal(ins.trueChannel, null);
  }
});

test('多点击跨渠道人群确实存在（题面反例的生成侧保证）', () => {
  const w = generateWorld();
  assert.ok(w.counts.multiClickUsers >= 100);
  const cross = w.truthLinks.filter((t) => t.crossChannel);
  assert.ok(cross.length >= 50);
});

test('系统来源覆盖是部分的：约四成投放安装带参数，且参数渠道等于真值', () => {
  const w = generateWorld();
  const camp = w.installs.filter((i) => i.population === 'campaign');
  const withSys = camp.filter((i) => i.systemSource);
  const rate = withSys.length / camp.length;
  assert.ok(rate > 0.3 && rate < 0.55, `system coverage ${rate}`);
  for (const i of withSys) assert.equal(i.systemChannel, i.trueChannel);
  // iOS 覆盖显著低于安卓（平台覆盖不全）
  const android = camp.filter((i) => i.platform === 'android');
  const ios = camp.filter((i) => i.platform === 'ios');
  const aRate = android.filter((i) => i.systemSource).length / android.length;
  const iRate = ios.filter((i) => i.systemSource).length / ios.length;
  assert.ok(aRate > iRate + 0.2);
});

test('指纹共享簇存在：单一键上有大量记录（区分度不足的复现）', () => {
  const w = generateWorld();
  const freq = new Map();
  for (const c of w.clicks) {
    const k = fingerprintKey(c.fp);
    freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  const max = Math.max(...freq.values());
  assert.ok(max >= 30, `max key size ${max} 应形成批量设备簇`);
});

test('参数可覆盖且生效（小规模快速世界）', () => {
  const w = generateWorld({ seed: 999, campaignUsers: 20, organicUsers: 5, clickOnlyUsers: 5 });
  assert.equal(w.counts.campaignInstalls, 20);
  assert.equal(w.installs.length, 25);
  assert.equal(DEFAULT_SIM_PARAMS.windowDays, 7);
});
