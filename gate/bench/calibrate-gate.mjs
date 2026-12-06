
// 端到端校准：造一批固定种子的机型人群 → 前 60% 校准、后 40% 验证 → ±20% 校验。
// 要定住的三个数：
//   1) 活跃判定 —— 各厂商息屏后冻结的宽限时长（判定边界）；
//   2) 白名单引导 —— 首次开启时引导到的比例（引导覆盖率）；
//   3) 降级分界 —— 各厂商安全元件可写比例（卡模拟与二维码的分界）。
// 另对照两条路径：卡模拟 / 二维码，各算通行速度与机型覆盖，按两项指标选一条。
// 再校验：同一张卡刷两次给出同样结果；整段 trace 重放两次结果逐字节一致。
// 运行：node gate/bench/calibrate-gate.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VENDOR_POLICIES } from '../src/policy.mjs';
import { createCard, readerMatch } from '../src/emulation.mjs';
import { evaluatePass, chooseRoute, passageSpeed, passKey } from '../src/pass.mjs';
import { canonicalString } from '../src/canonical.mjs';

const TOLERANCE = 0.2;
const HERE = dirname(fileURLToPath(import.meta.url));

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

// 各厂商人群占比（按事故时公司同事的机型分布粗估）
export const VENDOR_WEIGHTS = Object.freeze({
  xiaomi: 0.30,
  huawei: 0.20,
  oppo: 0.15,
  vivo: 0.15,
  samsung: 0.10,
  stock: 0.10,
});

// 造人群。ground truth 与 policy 常数有意有小幅偏差，用来检验估计。
export function generateDevices({ seed = 20261207, n = 4000 } = {}) {
  const rand = mulberry32(seed);
  const vendors = Object.keys(VENDOR_WEIGHTS);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    // 按权重选厂商
    const u = rand();
    let acc = 0;
    let vendor = vendors[vendors.length - 1];
    for (const v of vendors) {
      acc += VENDOR_WEIGHTS[v];
      if (u <= acc) { vendor = v; break; }
    }
    const p = VENDOR_POLICIES[vendor];
    // 真实宽限时长：围绕 policy 常数 ±15% 波动，估计要能从 trace 里逼近真实值
    const graceJitter = 1 + (rand() * 0.3 - 0.15);
    const trueGraceMs = Math.round(p.freezeAfterOffMs * graceJitter);
    // 安全元件真实可写率：围绕 policy 的 seWriteRate ±12% 波动
    const seRateJitter = p.seWriteRate * (1 + (rand() * 0.24 - 0.12));
    const seAuthorized = rand() < seRateJitter;
    // 早上出门前：清理过后台的比例；进白名单的比例。
    // 白名单进得少是事故的一部分：多数人没进，息屏后就被冻结。
    const clearedRecents = rand() < 0.55;
    const whitelistRate = { xiaomi: 0.22, huawei: 0.18, oppo: 0.20, vivo: 0.20, samsung: 0.35, stock: 0 }[vendor];
    const whitelisted = rand() < whitelistRate;
    // 到楼下时息屏时长：分钟级，对数正态，中位约 6 分钟
    const offForMs = Math.max(2000, Math.exp(gaussian(rand, Math.log(6 * 60 * 1000), 0.7)));
    // 读到门禁要的扇区（a5）里，系统生成的默认数据往往不是门禁要的
    const card = createCard({
      id: `card-${i}`,
      sectors: [{ id: 'a5', data: 'sys-default', origin: 'system' }],
      systemSectors: [{ id: 'a5', data: 'sys-default' }],
    });
    out.push({
      i, vendor, trueGraceMs, seAuthorized, clearedRecents, whitelisted, offForMs,
      card, sector: 'a5', expected: `gate-${i}`,
    });
  }
  return { seed, n, devices: out };
}

export function splitDevices(trace, ratio = 0.6) {
  const cut = Math.floor(trace.devices.length * ratio);
  return { cut, train: trace.devices.slice(0, cut), test: trace.devices.slice(cut) };
}

// 真实活跃：白名单 → 活跃；否则在真实宽限内活跃；否则冻结。
// 亮屏时不参与（早高峰都息屏）。
export function trueActive(d, foregroundService = true) {
  if (d.whitelisted) return true;
  if (foregroundService && !VENDOR_POLICIES[d.vendor].fgsHolds) return false;
  return d.offForMs < d.trueGraceMs;
}

// 估计 1：从 trace 观测到的「息屏多久后首次失败」估宽限。
// 对厂商认可 FGS 的机型：息屏 off 时刷一次，off < grace 成功、off >= grace 失败。
// 因此 grace 落在 [窗口内最大成功 off, 最小失败 off] 区间里，取区间中点。
// 前提是样本在边界两侧各有一些（早高峰息屏时长的分布覆盖了这个区间）。
export const OBSERVE_CAP_MS = 30 * 60 * 1000; // 30 分钟以上视为已冻结
export function estimateGrace(devices) {
  const byVendor = new Map();
  for (const d of devices) {
    if (d.whitelisted) continue;
    if (!VENDOR_POLICIES[d.vendor].fgsHolds) continue;
    const off = Math.min(d.offForMs, OBSERVE_CAP_MS);
    if (!byVendor.has(d.vendor)) byVendor.set(d.vendor, { ok: [], fail: [] });
    const b = byVendor.get(d.vendor);
    if (off < d.trueGraceMs) b.ok.push(off);
    else b.fail.push(off);
  }
  const est = {};
  for (const [v, b] of byVendor) {
    if (!b.ok.length || !b.fail.length) continue;
    const lo = Math.max(...b.ok);
    const hi = Math.min(...b.fail);
    est[v] = (lo + hi) / 2;
  }
  return est;
}

// 估计 2：白名单引导的有效覆盖 = 需要白名单的机型里，最终真的进了白名单的比例。
// 引导只有落在「首次开启功能」时才有用：用户还没到门口，有时间照步骤做。
// 落在刷卡失败时，人已经在门口，步骤再准也来不及——那批人算没覆盖。
// 各家步骤的照做率不同（步骤越长、入口越深，照做率越低）。
export const GUIDE_OPT_IN = Object.freeze({
  xiaomi: 0.62, huawei: 0.58, oppo: 0.55, vivo: 0.60, samsung: 0.70, stock: 0.80,
});
export function guidanceCoverage(devices, { atFirstEnable = true } = {}) {
  const rand = mulberry32(20261207);
  const optIn = devices.map(() => rand());
  let need = 0;
  let covered = 0;
  devices.forEach((d, i) => {
    if (!VENDOR_POLICIES[d.vendor].whitelistRequired) return;
    need += 1;
    if (!atFirstEnable) return; // 失败时引导：已到门口，有效覆盖为 0
    if (optIn[i] < (GUIDE_OPT_IN[d.vendor] ?? 0.6)) covered += 1;
  });
  return { need, covered, rate: need ? covered / need : 0 };
}
// 失败时引导的反例：同样一批人，引导推迟到失败那一刻，有效覆盖
export function guidanceAtFailure(devices) {
  return guidanceCoverage(devices, { atFirstEnable: false });
}

// 估计 3：安全元件可写率 = 拿到写权限的机型比例（降级分界的观测值）。
export function estimateSeRate(devices) {
  const byVendor = new Map();
  for (const d of devices) {
    if (!byVendor.has(d.vendor)) byVendor.set(d.vendor, { n: 0, ok: 0 });
    const b = byVendor.get(d.vendor);
    b.n += 1;
    if (d.seAuthorized) b.ok += 1;
  }
  const out = {};
  for (const [v, b] of byVendor) out[v] = b.ok / b.n;
  return out;
}

// 单个设备走一遍判定：先算可用（活跃 + SE），再过路径。
export function judge(d, { foregroundService = true, offForMs = d.offForMs } = {}) {
  const active = d.whitelisted ? true : foregroundService
    ? (VENDOR_POLICIES[d.vendor].fgsHolds ? offForMs < VENDOR_POLICIES[d.vendor].freezeAfterOffMs : false)
    : false;
  const r = evaluatePass({ active, seAuthorized: d.seAuthorized, card: d.card, sector: d.sector, expected: d.expected });
  return r;
}

export function evaluate(devices, { foregroundService = true } = {}) {
  const results = devices.map((d) => judge(d, { foregroundService }));
  const cardDirect = results.filter((r) => r.route === 'card').length;
  const qr = results.filter((r) => r.route === 'qr').length;
  const none = results.filter((r) => !r.ok).length;
  const activeTrue = devices.filter((d) => trueActive(d, foregroundService)).length;
  return { n: devices.length, cardDirect, qr, none, activeRate: activeTrue / devices.length };
}

function relErr(est, truth) {
  return truth === 0 ? (est === 0 ? 0 : 1) : Math.abs(est - truth) / truth;
}

export function run() {
  const trace = generateDevices();
  const { cut, train, test } = splitDevices(trace);
  const full = trace.devices;

  const splits = { train, test, full };
  const graceEst = {};
  const seEst = {};
  const guide = {};
  const guideItem = {};
  for (const [k, xs] of Object.entries(splits)) {
    graceEst[k] = estimateGrace(xs);
    seEst[k] = estimateSeRate(xs);
    const g = guidanceCoverage(xs);
    guide[k] = g.rate;
    guideItem[k] = g;
  }
  // 引导的反例：把引导挪到失败时，有效覆盖
  const guideFailure = {};
  for (const [k, xs] of Object.entries(splits)) guideFailure[k] = guidanceAtFailure(xs).rate;
  // 真实值（全量）作为参照
  const graceTruth = {};
  const seTruth = {};
  for (const d of full) {
    if (!VENDOR_POLICIES[d.vendor].fgsHolds) continue;
    if (!graceTruth[d.vendor]) graceTruth[d.vendor] = { sum: 0, n: 0 };
    graceTruth[d.vendor].sum += d.trueGraceMs;
    graceTruth[d.vendor].n += 1;
  }
  for (const [v, b] of Object.entries(graceTruth)) graceTruth[v] = b.sum / b.n;
  for (const d of full) {
    if (!seTruth[d.vendor]) seTruth[d.vendor] = { sum: 0, n: 0 };
    seTruth[d.vendor].sum += d.seAuthorized ? 1 : 0;
    seTruth[d.vendor].n += 1;
  }
  for (const v of Object.keys(seTruth)) seTruth[v] = seTruth[v].sum / seTruth[v].n;

  // 三个数的误差：训练/测试对全量参照
  const graceErrs = {};
  for (const v of Object.keys(graceTruth)) {
    graceErrs[v] = {
      train: graceEst.train[v] !== undefined ? relErr(graceEst.train[v], graceTruth[v]) : null,
      test: graceEst.test[v] !== undefined ? relErr(graceEst.test[v], graceTruth[v]) : null,
      full: graceEst.full[v] !== undefined ? relErr(graceEst.full[v], graceTruth[v]) : null,
    };
  }
  const graceMaxErr = Math.max(0, ...Object.values(graceErrs).flatMap((e) => [e.train ?? 0, e.test ?? 0]));
  const seErrs = {};
  for (const v of Object.keys(seTruth)) {
    seErrs[v] = {
      train: relErr(seEst.train[v], seTruth[v]),
      test: relErr(seEst.test[v], seTruth[v]),
      full: relErr(seEst.full[v], seTruth[v]),
    };
  }
  const seMaxErr = Math.max(0, ...Object.values(seErrs).flatMap((e) => [e.train, e.test]));
  const guideErr = {
    train: relErr(guide.train, guide.full),
    test: relErr(guide.test, guide.full),
  };
  const guideMaxErr = Math.max(guideErr.train, guideErr.test);

  // 两条路径对照：机型覆盖与通行速度。设备是否「卡模拟可用」按真实活跃 + SE 可写算。
  const devicesForRoutes = full.map((d) => ({
    active: trueActive(d),
    seAuthorized: d.seAuthorized,
    cardWritable: true,
    canQr: true,
  }));
  const compare = chooseRoute(devicesForRoutes);

  // 反例：只做引导不做降级 —— 无安全元件权限的机型永远刷不开
  const noSe = devicesForRoutes.filter((d) => !d.seAuthorized).length;
  const noSeFailRate = noSe / full.length;

  // 同一张卡刷两次：结果逐字段相同
  const sample = full.slice(0, 200);
  const replay = sample.every((d) => {
    const k1 = passKey({ active: true, seAuthorized: d.seAuthorized, card: d.card, sector: d.sector, expected: d.expected });
    const k2 = passKey({ active: true, seAuthorized: d.seAuthorized, card: d.card, sector: d.sector, expected: d.expected });
    const r1 = evaluatePass({ active: true, seAuthorized: d.seAuthorized, card: d.card, sector: d.sector, expected: d.expected });
    const r2 = evaluatePass({ active: true, seAuthorized: d.seAuthorized, card: d.card, sector: d.sector, expected: d.expected });
    return k1 === k2 && canonicalString(r1) === canonicalString(r2);
  });
  // 整段重放：同一 seed 生成两次，结果一致
  const again = generateDevices();
  const traceStable = canonicalString(trace.devices.map((d) => ({ i: d.i, vendor: d.vendor, offForMs: d.offForMs, se: d.seAuthorized, fp: d.card.fingerprint() })))
    === canonicalString(again.devices.map((d) => ({ i: d.i, vendor: d.vendor, offForMs: d.offForMs, se: d.seAuthorized, fp: d.card.fingerprint() })));

  const evalFull = evaluate(full);
  const evalTrain = evaluate(train);
  const evalTest = evaluate(test);

  const result = {
    seed: trace.seed,
    n: trace.n,
    ratio: 0.6,
    split: { train: train.length, test: test.length },
    activeDecision: {
      rule: 'whitelist → active; else offForMs < vendor grace; FGS only holds on vendors where fgsHolds',
      graceTruth,
      estimated: graceEst,
      maxErr: graceMaxErr,
      errs: graceErrs,
      withinTolerance: graceMaxErr <= TOLERANCE,
    },
    whitelistGuidance: {
      rule: 'guide at first enable only, never at gate failure',
      coverage: guide,
      items: guideItem,
      err: guideErr,
      maxErr: guideMaxErr,
      withinTolerance: guideMaxErr <= TOLERANCE,
      counterexampleAtFailure: guideFailure,
      optIn: GUIDE_OPT_IN,
    },
    degradeBoundary: {
      rule: 'card if sector writable && SE authorized; else QR',
      seTruth,
      estimated: seEst,
      maxErr: seMaxErr,
      errs: seErrs,
      withinTolerance: seMaxErr <= TOLERANCE,
    },
    routes: compare,
    guidanceOnlyCounterexample: { noSeDevices: noSe, failRate: noSeFailRate },
    evaluation: { full: evalFull, train: evalTrain, test: evalTest },
    replay: { sameCardTwiceStable: replay, traceStable },
    ok: graceMaxErr <= TOLERANCE && guideMaxErr <= TOLERANCE && seMaxErr <= TOLERANCE && replay && traceStable,
  };
  return result;
}

export function main() {
  const r = run();
  const out = join(HERE, 'calibration-results.json');
  writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`);
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    ok: r.ok,
    activeMaxErr: r.activeDecision.maxErr,
    guideMaxErr: r.whitelistGuidance.maxErr,
    degradeMaxErr: r.degradeBoundary.maxErr,
    routes: r.routes,
    replay: r.replay,
  }, null, 2));
  if (!r.ok) process.exitCode = 1;
  return r;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
