// 确定性仿真世界：生成「网页点击 → 商店 → 安装 → 首次打开」全链路事件，
// 并保留潜真值（每个投放安装真实的最后一次点击渠道），用于算覆盖率/准确率。
//
// 世界参数对应事故描述的量级与机理：
//   - 800 个投放安装 = 投放后台口径的 800 个新用户（campaignUsers）；
//   - 160 个自然量安装（没有任何广告点击），用来检验会不会把自然量张冠李戴成付费渠道；
//   - 120 个只点击未安装的用户，他们的待匹配记录是「巧合候选」的来源；
//   - 指纹模板池故意制造共享簇：12 个「批量设备」模板（同机型/同系统/同分辨率/同 /24，
//     每簇十几到二十几台）+ 84 个长尾模板，复现「同一机型同系统的人很多」；
//   - 点击→安装间隔用右偏对数正态（中位 5 分钟），P90 约 25 分钟，即阈值来源；
//   - 22% 投放用户有 2~3 次点击且跨渠道（最后一次点击归因的反例人群）；
//   - 10% 安装时 IP 相对点击时漂移（多数仍在同一 /16），检验 IP 粒度取舍；
//   - 系统安装来源参数只在部分平台/链路可用（安卓 Play 系约 55%，iOS 约 12%）。
//
// 全部随机数来自注入种子的 mulberry32；同参数同种子两次生成的事件逐字节一致。

import { mulberry32, weightedIndex, bernoulli, randInt, lognormalMinutes } from './rng.mjs';

export const CHANNELS = Object.freeze([
  { id: 'ch-feed', name: '信息流广告' },
  { id: 'ch-search', name: '搜索广告' },
  { id: 'ch-video', name: '短视频广告' },
  { id: 'ch-social', name: '社交广告' },
]);

export const DEFAULT_SIM_PARAMS = Object.freeze({
  seed: 20261203,
  windowStart: Date.UTC(2026, 10, 26, 0, 0, 0), // 2026-11-26T00:00:00Z
  windowDays: 7,
  campaignUsers: 800,
  organicUsers: 160,
  clickOnlyUsers: 120,
  channelWeights: [0.38, 0.27, 0.22, 0.13],
  multiClickProb: 0.22, // 投放用户中点击 ≥2 次的比例
  threeClickCondProb: 0.23, // 多点击用户里有 3 次点击的条件比例
  gapMuMinutes: Math.log(5), // 末次点击→安装：中位 5 分钟
  gapSigma: 1.25,
  interClickMuMinutes: Math.log(240), // 相邻点击间隔：中位 4 小时
  interClickSigma: 1.35,
  ipDriftProb: 0.1,
  ipDriftSame16Prob: 0.8,
  androidShare: 0.72,
  sysSourceAndroidProb: 0.55,
  sysSourceIosProb: 0.12,
  batchUserShare: 0.18,
  batchTemplateCount: 12,
  regularTemplateCount: 84,
});

// 机型目录：精确型号代码 + 系统族 + 常见系统版本 + 物理分辨率 + 流行度权重。
const MODEL_CATALOG = [
  { model: '2304FPN6DG', os: 'android', versions: ['13', '14'], screens: [[1080, 2400], [1080, 2460]], pop: 12 },
  { model: '2210132C', os: 'android', versions: ['13', '14', '14.1'], screens: [[1080, 2400]], pop: 8 },
  { model: 'SM-S918B', os: 'android', versions: ['13', '14'], screens: [[1440, 3088]], pop: 7 },
  { model: 'SM-A546B', os: 'android', versions: ['13', '14'], screens: [[1080, 2340]], pop: 11 },
  { model: 'CPH2519', os: 'android', versions: ['13', '14'], screens: [[1080, 2412]], pop: 7 },
  { model: 'V2244A', os: 'android', versions: ['13', '14'], screens: [[1080, 2360]], pop: 8 },
  { model: 'BRA-AL00', os: 'android', versions: ['12', '13', '14'], screens: [[1080, 2400]], pop: 9 },
  { model: 'Pixel8', os: 'android', versions: ['14', '15'], screens: [[1080, 2400]], pop: 5 },
  { model: 'RMX3700', os: 'android', versions: ['13', '14'], screens: [[1080, 2400]], pop: 6 },
  { model: 'M2010J19SC', os: 'android', versions: ['12', '13'], screens: [[1080, 2340]], pop: 7 },
  { model: 'T610K', os: 'android', versions: ['12', '13'], screens: [[720, 1600]], pop: 5 },
  { model: 'RKY-AN00', os: 'android', versions: ['13', '14'], screens: [[1080, 2400]], pop: 7 },
  { model: 'iPhone15,2', os: 'ios', versions: ['17.4', '17.5', '18.0'], screens: [[1179, 2556]], pop: 10 },
  { model: 'iPhone14,5', os: 'ios', versions: ['17.4', '17.5', '18.0'], screens: [[1170, 2532]], pop: 12 },
  { model: 'iPhone16,2', os: 'ios', versions: ['18.0', '18.1'], screens: [[1206, 2622]], pop: 6 },
  { model: 'iPhone12,1', os: 'ios', versions: ['16.6', '17.4'], screens: [[828, 1792]], pop: 8 },
];

// IP /24 段目录（a.b.c），同 /16 的段用于漂移建模；weight 是该段的设备热度。
const IP_SEGMENTS = [
  { ip24: '112.97.42', prefix16: '112.97', weight: 14 },
  { ip24: '112.97.118', prefix16: '112.97', weight: 8 },
  { ip24: '117.136.28', prefix16: '117.136', weight: 12 },
  { ip24: '117.136.77', prefix16: '117.136', weight: 6 },
  { ip24: '183.232.96', prefix16: '183.232', weight: 10 },
  { ip24: '183.232.201', prefix16: '183.232', weight: 5 },
  { ip24: '223.104.12', prefix16: '223.104', weight: 11 },
  { ip24: '223.104.88', prefix16: '223.104', weight: 7 },
  { ip24: '36.112.24', prefix16: '36.112', weight: 9 },
  { ip24: '36.112.150', prefix16: '36.112', weight: 4 },
  { ip24: '111.202.60', prefix16: '111.202', weight: 8 },
  { ip24: '218.26.10', prefix16: '218.26', weight: 5 },
  { ip24: '27.115.100', prefix16: '27.115', weight: 8 },
  { ip24: '61.140.22', prefix16: '61.140', weight: 9 },
  { ip24: '59.173.18', prefix16: '59.173', weight: 5 },
  { ip24: '101.86.40', prefix16: '101.86', weight: 7 },
  { ip24: '140.207.180', prefix16: '140.207', weight: 6 },
  { ip24: '120.232.10', prefix16: '120.232', weight: 6 },
  { ip24: '120.232.11', prefix16: '120.232', weight: 4 },
  { ip24: '202.38.64', prefix16: '202.38', weight: 5 },
  { ip24: '106.38.120', prefix16: '106.38', weight: 6 },
  { ip24: '153.3.88', prefix16: '153.3', weight: 4 },
];

function pickModel(rng) {
  return MODEL_CATALOG[weightedIndex(rng, MODEL_CATALOG.map((m) => m.pop))];
}
function pickIpSegment(rng) {
  return IP_SEGMENTS[weightedIndex(rng, IP_SEGMENTS.map((s) => s.weight))];
}
function makeIp(rng, seg) {
  return `${seg.ip24}.${randInt(rng, 1, 254)}`;
}

// 构造指纹模板目录（目录本身用独立派生种子，不消耗事件流随机序列）。
function buildTemplates(seed, params) {
  const cat = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const templates = [];

  // 批量设备模板：少量精确四元组，热度高，模拟整批同配设备（企业机/渠道批采/同机房 NAT）。
  for (let i = 0; i < params.batchTemplateCount; i++) {
    const m = MODEL_CATALOG[Math.floor(cat() * MODEL_CATALOG.length)];
    const version = m.versions[Math.floor(cat() * m.versions.length)];
    const screen = m.screens[Math.floor(cat() * m.screens.length)];
    const seg = IP_SEGMENTS[Math.floor(cat() * IP_SEGMENTS.length)];
    templates.push({
      id: `tpl-batch-${String(i + 1).padStart(2, '0')}`,
      kind: 'batch',
      model: m.model, os: m.os, version, screenW: screen[0], screenH: screen[1],
      ip24: seg.ip24, prefix16: seg.prefix16,
      batchSize: randInt(cat, 8, 22),
      weight: 0, // 批量用户按 batchSize 加权单独分配
    });
  }

  // 长尾模板：随机组合，热度 = 机型流行度 × IP 热度 × 随机因子（制造幂律式不均衡）。
  for (let i = 0; i < params.regularTemplateCount; i++) {
    const m = pickModel(cat);
    const version = m.versions[Math.floor(cat() * m.versions.length)];
    const screen = m.screens[Math.floor(cat() * m.screens.length)];
    const seg = pickIpSegment(cat);
    templates.push({
      id: `tpl-reg-${String(i + 1).padStart(3, '0')}`,
      kind: 'regular',
      model: m.model, os: m.os, version, screenW: screen[0], screenH: screen[1],
      ip24: seg.ip24, prefix16: seg.prefix16,
      batchSize: 0,
      weight: m.pop * seg.weight * (0.4 + cat() * 1.6),
    });
  }
  return templates;
}

function fpFromTemplate(rng, t) {
  const seg = IP_SEGMENTS.find((s) => s.ip24 === t.ip24) ?? { ip24: t.ip24 };
  return {
    model: t.model,
    os: t.os,
    osVersion: t.version,
    screenWidth: t.screenW,
    screenHeight: t.screenH,
    ip: makeIp(rng, seg),
  };
}

// 安装时 IP 漂移：多数在同一 /16 内换 /24（移动基站池切换），少数跨 /16（WiFi↔蜂窝）。
// 调用方已按 ipDriftProb 判定是否漂移，这里只负责产出漂移后的指纹。
function driftInstallFp(rng, fp) {
  const current = IP_SEGMENTS.find((s) => fp.ip.startsWith(s.ip24 + '.'));
  if (bernoulli(rng, 0.8) && current) {
    const same16 = IP_SEGMENTS.filter((s) => s.prefix16 === current.prefix16 && s.ip24 !== current.ip24);
    if (same16.length > 0) {
      const seg = same16[Math.floor(rng() * same16.length)];
      return { ...fp, ip: makeIp(rng, seg) };
    }
  }
  const seg = IP_SEGMENTS[Math.floor(rng() * IP_SEGMENTS.length)];
  return { ...fp, ip: makeIp(rng, seg) };
}

function channelIdAt(rng, params) {
  return CHANNELS[weightedIndex(rng, params.channelWeights)].id;
}

// 生成整个世界。返回事件 + 潜真值链路 + 统计元信息。
export function generateWorld(overrides = {}) {
  const params = { ...DEFAULT_SIM_PARAMS, ...overrides };
  const rng = mulberry32(params.seed);
  const templates = buildTemplates(params.seed, params);
  const batchTemplates = templates.filter((t) => t.kind === 'batch');
  const regularTemplates = templates.filter((t) => t.kind === 'regular');
  const regularWeights = regularTemplates.map((t) => t.weight);
  const batchWeights = batchTemplates.map((t) => t.batchSize);

  const windowEnd = params.windowStart + params.windowDays * 86400_000;
  const clicks = [];
  const installs = [];
  const truthLinks = [];
  let clickSeq = 0;
  let installSeq = 0;
  const newClickId = () => `clk-${String(++clickSeq).padStart(5, '0')}`;
  const newInstallId = () => `ins-${String(++installSeq).padStart(5, '0')}`;

  const drawTemplate = () => {
    if (bernoulli(rng, params.batchUserShare)) {
      return batchTemplates[weightedIndex(rng, batchWeights)];
    }
    return regularTemplates[weightedIndex(rng, regularWeights)];
  };

  // 生成一个用户的指纹（点击侧）；installFp 可能 IP 漂移。
  const userFps = () => {
    const t = drawTemplate();
    const clickFp = fpFromTemplate(rng, t);
    let installFp = clickFp;
    if (bernoulli(rng, params.ipDriftProb)) installFp = driftInstallFp(rng, clickFp);
    return { tpl: t, clickFp, installFp };
  };

  // ---- 投放安装用户（800）：每人至少一次广告点击，末次点击渠道为潜真值 ----
  let multiClickUsers = 0;
  let crossChannelUsers = 0;
  for (let u = 0; u < params.campaignUsers; u++) {
    const userId = `u-camp-${String(u + 1).padStart(4, '0')}`;
    const { clickFp, installFp } = userFps();

    const lastChannel = channelIdAt(rng, params);
    let nClicks = 1;
    if (bernoulli(rng, params.multiClickProb)) {
      nClicks = bernoulli(rng, params.threeClickCondProb) ? 3 : 2;
      multiClickUsers++;
    }

    // 时间轴（严格因果且全部落在窗口内）：先抽安装时刻（窗口第 3.5 天 ~ 结束，
    // 给多点击回推留足余量），再按「末次点击→安装」的正常耗时回推末次点击；
    // 多点击路径的前序点击再逐段向前推。
    const installTsRaw = params.windowStart + (3.5 + rng() * (params.windowDays - 3.5)) * 86400_000;
    const gapMin = Math.min(lognormalMinutes(rng, params.gapMuMinutes, params.gapSigma), 12 * 60);
    const clickTimes = new Array(nClicks);
    clickTimes[nClicks - 1] = installTsRaw - gapMin * 60000;
    for (let k = nClicks - 2; k >= 0; k--) {
      // 一半多点击是同一次浏览里的连续点击（分钟级，正是「点了两个渠道再装」反例）；
      // 另一半是跨时段/跨天的路径（小时~天级）。间隔都设上限，保证首点击仍在窗口内。
      const inSession = bernoulli(rng, 0.5);
      const deltaMin = inSession
        ? Math.min(lognormalMinutes(rng, Math.log(3), 0.8), 30)
        : Math.min(lognormalMinutes(rng, params.interClickMuMinutes, params.interClickSigma), 30 * 60);
      clickTimes[k] = clickTimes[k + 1] - deltaMin * 60000;
    }
    const installTs = Math.round(installTsRaw);

    // 渠道序列：末次强制为真值 lastChannel；多点击时前面的点击随机，
    // 并保证至少一条前导点击来自不同渠道（题面反例：点了两个不同渠道再安装）。
    const channels = [];
    for (let k = 0; k < nClicks - 1; k++) channels.push(channelIdAt(rng, params));
    channels.push(lastChannel);
    if (nClicks > 1 && channels.slice(0, -1).every((c) => c === lastChannel)) {
      let other = channelIdAt(rng, params);
      while (other === lastChannel) other = channelIdAt(rng, params);
      channels[0] = other;
      crossChannelUsers++;
    } else if (nClicks > 1) {
      crossChannelUsers++;
    }

    const clickIds = [];
    for (let k = 0; k < nClicks; k++) {
      const id = newClickId();
      clickIds.push(id);
      clicks.push({ id, userId, ts: Math.round(clickTimes[k]), channel: channels[k], fp: clickFp });
    }

    const platform = bernoulli(rng, params.androidShare) ? 'android' : 'ios';
    const sysProb = platform === 'android' ? params.sysSourceAndroidProb : params.sysSourceIosProb;
    const hasSystemSource = bernoulli(rng, sysProb);
    const systemSource = hasSystemSource
      ? platform === 'android'
        ? (bernoulli(rng, 0.85) ? 'google_play_referrer' : 'oem_store_referrer')
        : 'app_store_attribution'
      : null;

    const installId = newInstallId();
    installs.push({
      id: installId,
      userId,
      ts: installTs,
      platform,
      population: 'campaign',
      trueChannel: lastChannel,
      systemSource,
      systemChannel: hasSystemSource ? lastChannel : null,
      fp: installFp,
    });

    const lastClickId = clickIds[nClicks - 1];
    const lastClickTs = Math.round(clickTimes[nClicks - 1]);
    truthLinks.push({
      installId,
      clickId: lastClickId,
      userId,
      channel: lastChannel,
      gapMs: installTs - lastClickTs,
      gapMinutes: (installTs - lastClickTs) / 60000,
      nClicks,
      crossChannel: nClicks > 1 && channels.slice(0, -1).some((c) => c !== lastChannel),
    });
  }

  // ---- 自然量安装（160）：无点击，不应该被记到任何付费渠道 ----
  for (let u = 0; u < params.organicUsers; u++) {
    const userId = `u-org-${String(u + 1).padStart(4, '0')}`;
    const { installFp } = userFps();
    const installTs = params.windowStart + rng() * params.windowDays * 86400_000;
    const platform = bernoulli(rng, params.androidShare) ? 'android' : 'ios';
    installs.push({
      id: newInstallId(),
      userId,
      ts: Math.round(installTs),
      platform,
      population: 'organic',
      trueChannel: null,
      systemSource: null,
      systemChannel: null,
      fp: installFp,
    });
  }

  // ---- 只点击未安装用户（120）：只产生待匹配点击，是巧合候选的来源 ----
  for (let u = 0; u < params.clickOnlyUsers; u++) {
    const userId = `u-click-${String(u + 1).padStart(4, '0')}`;
    const { clickFp } = userFps();
    const ts = params.windowStart + rng() * params.windowDays * 86400_000;
    clicks.push({
      id: newClickId(),
      userId,
      ts: Math.round(ts),
      channel: channelIdAt(rng, params),
      fp: clickFp,
    });
  }

  return {
    params,
    window: { start: params.windowStart, end: windowEnd, days: params.windowDays },
    channels: CHANNELS,
    clicks,
    installs,
    truthLinks,
    templates,
    counts: {
      clicks: clicks.length,
      installs: installs.length,
      campaignInstalls: params.campaignUsers,
      organicInstalls: params.organicUsers,
      clickOnlyUsers: params.clickOnlyUsers,
      multiClickUsers,
      crossChannelUsers,
      systemSourceInstalls: installs.filter((i) => i.systemSource).length,
      androidInstalls: installs.filter((i) => i.platform === 'android').length,
      iosInstalls: installs.filter((i) => i.platform === 'ios').length,
    },
  };
}
