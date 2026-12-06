
// 两条路径对照：卡模拟 vs 二维码，各算通行速度与机型覆盖。
// 卡模拟：单次通行快，但需要「系统活跃 + 能写入读卡器要的扇区 + 安全元件授权」；
// 二维码：几乎全机型可用，但多一步打开 App、亮屏拉满，且对屏幕亮度敏感。
// 组合路径（卡模拟优先、失败降级二维码）也参与排序——它覆盖 = 二维码的覆盖，
// 速度 = 按设备实际落点加权，正好检验「只做引导不做降级」的反例。
import { planRoute } from './emulation.mjs';
import { canonicalString } from './canonical.mjs';

// 一次通行的判定。纯函数：不改卡、不碰时钟，同样的输入必须给出同样的输出。
//   planRoute 定该走卡还是降级二维码（降级边界 = 能否写入指定扇区）；
//   卡路径要求系统活跃，不活跃时同样降级二维码。
export function evaluatePass({ active = false, seAuthorized = false, card = null, sector, expected } = {}) {
  const plan = planRoute({ card, sector, expected, seAuthorized });
  if (plan.route === 'card' && active) {
    return { ok: true, route: 'card', reason: plan.write ? 'card_writable' : 'card_ready', sector, needsBrightness: false };
  }
  return {
    ok: true,
    route: 'qr',
    reason: plan.route === 'card' ? 'inactive' : plan.reason,
    sector,
    needsBrightness: true,
  };
}

// 通行结果的可复算键：同一张卡、同一台设备、同样的前提，刷两次要一模一样。
export function passKey({ active, seAuthorized, card, sector, expected }) {
  return canonicalString({
    active,
    seAuthorized,
    card: card ? { id: card.id, fp: card.fingerprint() } : null,
    sector,
    expected,
  });
}

export const ROUTE_PROFILES = Object.freeze({
  card: { name: 'card', passMs: 1200, prepMs: 0, requiresSE: true, requiresActive: true },
  qr: { name: 'qr', passMs: 2400, prepMs: 1800, requiresSE: false, requiresActive: false },
  hybrid: { name: 'hybrid', passMs: null, prepMs: null, requiresSE: false, requiresActive: false },
});

export const ROUTES = Object.freeze(['card', 'qr', 'hybrid']);

export function passageSpeed(route, { attempts = 1 } = {}) {
  const p = ROUTE_PROFILES[route];
  if (!p || p.passMs === null) return null;
  const n = Math.max(1, attempts);
  // 首次尝试计入准备成本；失败重试只计通行耗时
  return { route, ms: p.prepMs + p.passMs * n, attempts: n };
}

// 某台设备在卡模拟路径下能否直接刷开
export function cardUsable(d) {
  return Boolean(d.active && d.seAuthorized && d.cardWritable !== false);
}

export function deviceCoverage(route, devices) {
  if (!ROUTE_PROFILES[route]) return null;
  const total = devices.length;
  let covered = 0;
  if (route === 'card') covered = devices.filter(cardUsable).length;
  // 二维码与组合路径：只要能亮屏出示，就能用
  else covered = devices.filter((d) => d.canQr !== false).length;
  return { route, covered, total, rate: total ? covered / total : 0 };
}

// 组合路径的通行速度：能走卡模拟的设备走卡，其余走二维码。
export function hybridSpeed(devices) {
  if (!devices.length) return { route: 'hybrid', ms: 0, cardShare: 0 };
  const cardMs = passageSpeed('card').ms;
  const qrMs = passageSpeed('qr').ms;
  let sum = 0;
  let cards = 0;
  for (const d of devices) {
    if (cardUsable(d)) { sum += cardMs; cards += 1; } else sum += qrMs;
  }
  return { route: 'hybrid', ms: sum / devices.length, cardShare: cards / devices.length };
}

// 按两项指标选一条：先过覆盖率下限，再比通行速度。
// 覆盖率下限的理由：早高峰堵在楼下时，「刷不开」比「刷得慢」严重得多；
// 覆盖差得太多，速度再快也没意义（反例：只做引导不做降级）。
export function chooseRoute(devices, { minCoverage = 0.9 } = {}) {
  const rows = ROUTES.map((r) => {
    const cov = deviceCoverage(r, devices);
    const spd = r === 'hybrid' ? hybridSpeed(devices) : passageSpeed(r);
    return { route: r, coverage: cov.rate, covered: cov.covered, ms: spd.ms };
  });
  const passes = rows.filter((x) => x.coverage >= minCoverage);
  const pool = passes.length ? passes : rows.filter((x) => x.route !== 'card');
  pool.sort((a, b) => (b.coverage - a.coverage) || (a.ms - b.ms));
  return {
    rows,
    chosen: pool[0].route,
    minCoverage,
    cardOnly: rows.find((x) => x.route === 'card'),
    qrOnly: rows.find((x) => x.route === 'qr'),
  };
}
