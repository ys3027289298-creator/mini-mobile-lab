// 端到端校准：渠道配置 → 事件 trace → 前 60% 校准 → 测试段验证 → ±20% 校验
// 运行：node share/bench/calibrate-share.mjs
//
// 三个结论各自对照全量参考值：
// 1) 渠道过滤规则：可展示数 = 已安装数 × 支持当前内容类型的比例；
// 2) 回传超时：每个渠道历史回调耗时的 P90；
// 3) 降级策略：按渠道能力决定发图片 / 文本 + 摘要页链接。
// 另外校验同一份分享内容重放两次得到同一份渠道列表。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  canCarry,
  contentTypeOf,
  degradeFor,
  filterTargets,
  timeoutFor,
  comparePresentation,
} from '../src/channel.mjs';

const TOLERANCE = 0.2;
const HERE = dirname(fileURLToPath(import.meta.url));

// 渠道配置：安装率、是否支持图片、回调耗时画像、丢回传概率、使用频率
// 安装率是用户侧的期望值；历史数据里每场分享按这个概率判定装没装。
export const CHANNELS = Object.freeze([
  { id: 'chat', installRate: 0.95, supportsImage: true, supportsText: true, baseMs: 420, spreadMs: 120, tailRate: 0.05, tailMs: 900, lossRate: 0.08, freq: 0.26 },
  { id: 'moments', installRate: 0.88, supportsImage: true, supportsText: true, baseMs: 900, spreadMs: 250, tailRate: 0.06, tailMs: 1500, lossRate: 0.12, freq: 0.18 },
  { id: 'sms', installRate: 1.0, supportsImage: false, supportsText: true, baseMs: 1700, spreadMs: 400, tailRate: 0.04, tailMs: 1200, lossRate: 0.18, freq: 0.14 },
  { id: 'email', installRate: 0.55, supportsImage: true, supportsText: true, baseMs: 2600, spreadMs: 700, tailRate: 0.08, tailMs: 2000, lossRate: 0.10, freq: 0.12 },
  { id: 'notes', installRate: 0.70, supportsImage: true, supportsText: true, baseMs: 600, spreadMs: 180, tailRate: 0.05, tailMs: 1000, lossRate: 0.06, freq: 0.10 },
  { id: 'weibo', installRate: 0.30, supportsImage: true, supportsText: true, baseMs: 1200, spreadMs: 350, tailRate: 0.10, tailMs: 2500, lossRate: 0.20, freq: 0.08 },
  { id: 'copy', installRate: 1.0, supportsImage: false, supportsText: true, baseMs: 30, spreadMs: 10, tailRate: 0.02, tailMs: 100, lossRate: 0.01, freq: 0.07 },
  { id: 'slack', installRate: 0.40, supportsImage: true, supportsText: true, baseMs: 800, spreadMs: 200, tailRate: 0.05, tailMs: 800, lossRate: 0.15, freq: 0.05 },
]);

// mulberry32：种子 PRNG，保证同一 seed 的 trace 与统计结果可复现
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand, mu, sigma) {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// trace：每场分享的 payload + 各渠道的观测三元组：
//   installed：装没装（没装就不展示、也唤不起来）
//   lost / latencyMs：渠道接受内容后，会不会回调 / 多久回调。
//     按「无论原始内容是什么，若渠道能接受就回调」记：渠道的响应速度不随内容变，
//     变的是它收不收。
// 渠道收不收原始内容（拒收）放到策略层判定：默认带图硬发会拒收，
// 降级后同一渠道就能收；没回调的「一直分享中」靠超时兜底修。
export function generateTrace({ seed = 42, events = 1200, channels = CHANNELS } = {}) {
  const rand = mulberry32(seed);
  const out = [];
  for (let i = 0; i < events; i++) {
    const hasImage = rand() < 0.7;
    const payload = hasImage
      ? { images: 1, text: `分享 ${i}`, summaryUrl: `https://s/${i}`, imageUrl: `https://cdn/${i}.png` }
      : { text: `分享 ${i}` };
    const perChannel = [];
    for (const c of channels) {
      const installed = rand() < c.installRate;
      // 拒绝（rejected）是「原始内容」硬发时的判定；lost/latencyMs 是渠道自身的
      // 回调画像，与内容无关，装了就采样——降级后的文本与原始文本走同一画像。
      const rejected = installed && !canCarry(c, contentTypeOf(payload));
      const lost = installed && rand() < c.lossRate;
      let latencyMs = null;
      if (installed && !lost) {
        latencyMs = Math.max(1, gaussian(rand, c.baseMs, c.spreadMs));
        if (rand() < c.tailRate) latencyMs += c.tailMs * (0.5 + rand());
      }
      perChannel.push({ id: c.id, installed, rejected, lost, latencyMs });
    }
    out.push({ at: i * 1000, payload, perChannel });
  }
  return { seed, events, channels: channels.map((c) => ({ ...c })), eventsList: out };
}

export function splitTrace(trace, ratio = 0.6) {
  const cut = Math.floor(trace.eventsList.length * ratio);
  return { cut, train: trace.eventsList.slice(0, cut), test: trace.eventsList.slice(cut) };
}

// 某渠道在给定样本里的历史回调耗时（只统计真正回调了的；丢回传的没有耗时可统计）
function latencySamples(events, id) {
  const arr = [];
  for (const e of events) {
    const r = e.perChannel.find((x) => x.id === id);
    if (r?.installed && !r.rejected && !r.lost && Number.isFinite(r.latencyMs)) arr.push(r.latencyMs);
  }
  return arr;
}

function installRateOf(events, id) {
  if (!events.length) return 0;
  return events.filter((e) => e.perChannel.find((x) => x.id === id)?.installed).length / events.length;
}

// 可展示渠道数：逐场过滤后取均值，与「配置数 × 安装率 × 支持率」对照
function meanVisible(events, channels, contentType) {
  let total = 0;
  for (const e of events) {
    const list = e.perChannel
      .filter((x) => x.installed)
      .map((x) => ({ id: x.id, installed: true, ...channels.find((c) => c.id === x.id) }));
    total += filterTargets(list, { contentType }).length;
  }
  return events.length ? total / events.length : 0;
}

// 乘法式：Σ 安装率 × 该内容类型下是否支持
function formulaVisible(events, channels, contentType) {
  let sum = 0;
  for (const c of channels) sum += installRateOf(events, c.id) * (canCarry(c, contentType) ? 1 : 0);
  return sum;
}

function pctError(calib, ref) {
  if (!Number.isFinite(calib) || !Number.isFinite(ref) || ref === 0) return Infinity;
  return Math.abs(calib - ref) / ref;
}

export function run() {
  const trace = generateTrace({ seed: 42, events: 1200, channels: CHANNELS });
  const { cut, train, test } = splitTrace(trace, 0.6);

  // ---- 1. 渠道过滤规则：训练段的安装率/支持率 vs 全量 ----
  const filterChecks = [];
  for (const c of CHANNELS) {
    const calibRate = installRateOf(train, c.id);
    const refRate = installRateOf(trace.eventsList, c.id);
    filterChecks.push({
      metric: `installRate:${c.id}`,
      calib: Math.round(calibRate * 1000) / 1000,
      reference: Math.round(refRate * 1000) / 1000,
      pass: pctError(calibRate, refRate) <= TOLERANCE,
    });
  }
  const calibVisibleImage = formulaVisible(train, CHANNELS, 'image');
  const refVisibleImage = formulaVisible(trace.eventsList, CHANNELS, 'image');
  const calibVisibleText = formulaVisible(train, CHANNELS, 'text');
  const refVisibleText = formulaVisible(trace.eventsList, CHANNELS, 'text');
  // 测试段实测均值 vs 全量乘法式：验证「配置数 × 安装率 × 支持率」这个式子
  const testVisibleImage = meanVisible(test, CHANNELS, 'image');
  const testVisibleText = meanVisible(test, CHANNELS, 'text');
  filterChecks.push(
    { metric: 'visible:image(train-vs-full)', calib: round2(calibVisibleImage), reference: round2(refVisibleImage), pass: pctError(calibVisibleImage, refVisibleImage) <= TOLERANCE },
    { metric: 'visible:text(train-vs-full)', calib: round2(calibVisibleText), reference: round2(refVisibleText), pass: pctError(calibVisibleText, refVisibleText) <= TOLERANCE },
    { metric: 'visible:image(实测-vs-式子)', calib: round2(testVisibleImage), reference: round2(refVisibleImage), pass: pctError(testVisibleImage, refVisibleImage) <= TOLERANCE },
    { metric: 'visible:text(实测-vs-式子)', calib: round2(testVisibleText), reference: round2(refVisibleText), pass: pctError(testVisibleText, refVisibleText) <= TOLERANCE },
  );

  // ---- 2. 回传超时：每渠道训练段 P90 vs 全量 P90 ----
  const timeouts = {};
  const timeoutChecks = [];
  for (const c of CHANNELS) {
    const calib = timeoutFor(latencySamples(train, c.id));
    const ref = timeoutFor(latencySamples(trace.eventsList, c.id));
    timeouts[c.id] = calib;
    timeoutChecks.push({
      metric: `timeout:${c.id}`,
      calib,
      reference: ref,
      samplesTrain: latencySamples(train, c.id).length,
      pass: pctError(calib, ref) <= TOLERANCE,
    });
  }

  // ---- 3. 降级策略：从训练段观测导出能力判定，与全量能力对照 ----
  // 能力判定不读配置里写死的 supportsImage，而是从观测推：
  // 该渠道在训练段收到过带图片的分享且回调了，说明它能收图片；
  // 样本不足或从没收到过图片回调，保守判为只收文本（退文本 + 摘要页链接）。
  const degradeChecks = [];
  let agree = 0;
  let judged = 0;
  for (const c of CHANNELS) {
    const rec = (e) => e.perChannel.find((x) => x.id === c.id) ?? {};
    const imgCalls = train.filter((e) => contentTypeOf(e.payload) === 'image' && rec(e).installed).length;
    const imgRet = train.filter((e) => contentTypeOf(e.payload) === 'image' && rec(e).installed && !rec(e).rejected).length;
    const imgDelivered = train.filter((e) => contentTypeOf(e.payload) === 'image' && rec(e).installed && !rec(e).rejected && !rec(e).lost).length;
    // 观测支持率：图片分享中被受理的比例；样本 < 5 不判。
    // 不用「回调率」：渠道自身的丢回传率会把它拉低，纯文本渠道的信号反而更清楚。
    const observed = imgCalls >= 5 ? (imgRet / imgCalls >= 0.5 ? 'image' : 'text') : 'unknown';
    const derivedTarget = { ...c, supportsImage: observed === 'image', supportsText: true };
    const calibKind = degradeFor(derivedTarget, { images: 1, text: 'x', summaryUrl: 'https://s/1' }).kind;
    const refKind = degradeFor(c, { images: 1, text: 'x', summaryUrl: 'https://s/1' }).kind;
    const ok = observed !== 'unknown' && calibKind === refKind;
    if (observed !== 'unknown') {
      judged++;
      if (ok) agree++;
    }
    degradeChecks.push({
      metric: `degrade:${c.id}`, observed, calib: calibKind, reference: refKind,
      imgCalls, imgRet, imgDelivered, pass: ok,
    });
  }

  // ---- 发送效果：修复后的「过滤 + 降级 + 超时」 vs 默认「带图硬发 + 无超时」 ----
  // 成功口径统一为「渠道回调了，且回调发生在用户还在页面的超时内」。基线侧：
  //   hardFail：渠道拒收原始内容（纯文本渠道收到图片）→「传图片直接失败」；
  //   pendingForever：渠道不回调、又没有超时兜底 →「界面一直停在分享中」。
  // 其中丢回传与「回调了但晚于用户耐心」都归入 pending：基线没有超时兜底，两种都会一直转。
  const policy = { success: 0, degradedSuccess: 0, timeout: 0, hidden: 0 };
  const baseline = { success: 0, hardFail: 0, pendingForever: 0 };
  for (const e of test) {
    const kind = contentTypeOf(e.payload);
    for (const r of e.perChannel) {
      const c = CHANNELS.find((x) => x.id === r.id);
      if (!c) continue;
      const onTime = !r.lost && Number.isFinite(r.latencyMs) && r.latencyMs <= timeouts[c.id];
      const baselineCarries = kind === 'image' ? c.supportsImage : c.supportsText;

      // 修复后：未安装不展示；装了就按能力降级，降级后的形态渠道一定能收，
      // 所以「原始内容是否被拒」对修复后不成立——渠道会按自身的回调画像回调。
      // 渠道自身的丢回传不会因内容变化而消失，超时兜底把它明确收尾为「超时」。
      if (r.installed) {
        const d = degradeFor(c, e.payload);
        if (d.kind === 'none') policy.hidden++;
        else if (onTime) {
          policy.success++;
          if (d.kind !== 'image') policy.degradedSuccess++;
        } else policy.timeout++;
      }
      // 基线：不分内容类型一律带图硬发，不降级、无超时兜底
      if (r.installed) {
        if (!baselineCarries) baseline.hardFail++;
        else if (r.lost || !Number.isFinite(r.latencyMs)) baseline.pendingForever++;
        else baseline.success++;
      }
    }
  }
  policy.successRate = round2(policy.success / Math.max(1, policy.success + policy.timeout + policy.hidden));
  baseline.successRate = round2(baseline.success / Math.max(1, baseline.success + baseline.hardFail + baseline.pendingForever));

  // ---- 两种选择方式：全部列出 vs 按频率排序折叠低频 ----
  const totalFreq = CHANNELS.reduce((a, c) => a + c.freq, 0);
  const sorted = [...CHANNELS].sort((a, b) => b.freq - a.freq);
  const folded = sorted.slice(5);
  const foldedMass = folded.reduce((a, c) => a + c.freq, 0) / totalFreq;
  const presentation = comparePresentation([
    { name: 'all', scanMs: 200, perItemMs: 60, items: CHANNELS.length, expandMs: 0, reachRate: 1.0 },
    // 折叠掉最低频的 3 个：要找的目标若在折叠区，需展开一次（按实测展开耗时），
    // 且一部分用户不会去展开，到达率按可见频率质量估算
    { name: 'frequency-fold', scanMs: 120, perItemMs: 60, items: sorted.length - folded.length, expandMs: foldedMass * 900, reachRate: 1 - foldedMass * 0.35 },
  ]);

  // ---- 重放确定性：同一份内容两次得到同一份渠道列表 ----
  const replayList = (payload) => CHANNELS
    .map((c) => ({ id: c.id, installed: true, ...c }))
    .filter((c) => canCarry(c, contentTypeOf(payload)));
  const replayImage = replayList({ images: 1 }).map((c) => c.id);
  const replayImage2 = replayList({ images: 1 }).map((c) => c.id);
  const replayText = replayList({ text: 'x' }).map((c) => c.id);
  const replayText2 = replayList({ text: 'x' }).map((c) => c.id);
  const replayStable = JSON.stringify(replayImage) === JSON.stringify(replayImage2)
    && JSON.stringify(replayText) === JSON.stringify(replayText2);

  const checks = [...filterChecks, ...timeoutChecks, ...degradeChecks];
  return {
    seed: trace.seed,
    events: trace.events,
    trainEvents: train.length,
    testEvents: test.length,
    calibration: {
      visibleImageFormula: round2(calibVisibleImage),
      visibleTextFormula: round2(calibVisibleText),
      timeouts,
      degradationAgreement: round2(agree / Math.max(1, judged)),
    },
    reference: {
      visibleImageFormula: round2(refVisibleImage),
      visibleTextFormula: round2(refVisibleText),
    },
    effect: {
      policy: { ...policy, successRate: policy.successRate },
      baseline: { ...baseline, successRate: baseline.successRate },
    },
    presentation,
    checks,
    allChecksPass: checks.every((c) => c.pass),
    replayStable,
  };
}

function round2(x) { return Math.round(x * 100) / 100; }

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = run();
  const outPath = join(HERE, 'calibration-results.json');
  writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  console.log(`\n结果已写入 ${outPath}`);
}
