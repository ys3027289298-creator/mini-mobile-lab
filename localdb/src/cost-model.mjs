// 迁移耗时模型（坑二）。
//
// 核心形式（题目给定）：
//   T = 记录数 N × 单条耗时 t_row(W, I) + 固定开销 F
// 单条耗时由「表宽 W（平均行字节数）」和「本次迁移写入/重建的索引数 I」决定，
// 按迁移操作 kind 分别标定系数：
//   t_row(W, I) = deviceScale × (a_kind + b_kind·W + c_kind·I)
// 于是：
//   T_hat  = deviceScale × (F_kind + N·(a_kind + b_kind·W + c_kind·I))
//   T_upper = T_hat × (1 + margin)     // margin=0.2，即「一个耗时上界」
//
// 系数由 localdb/bench/calibrate_cost.py 在真实 SQLite 上拟合，
// 写入 src/cost-calibration.json；真机差异用一次 2000 行探针求 deviceScale。
// 留出验证（未参与拟合的 N/W/I 组合）最大相对误差 <= 20%，
// 由 localdb/test/cost-model.test.mjs 对 bench/calibration-results.json 断言。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// JSON 缺失时的保守内置系数（量级来自同机标定，仅为兜底；正常路径读 JSON）。
const FALLBACK_CALIBRATION = {
  schemaVersion: 1,
  margin: 0.2,
  foregroundBudgetMs: 1000,
  probe: { N: 2000, W: 303, I: 1, referenceMs: 30 },
  kinds: {
    instant_add: { fixedMs: 0.6, a: 0, b: 0, c: 0 },
    backfill: { fixedMs: 2, a: 0.0002, b: 0.0000004, c: 0 },
    backfill_indexed: { fixedMs: 2, a: 0.0002, b: 0.0000004, c: 0.0001 },
    create_index: { fixedMs: 2, a: 0.0004, b: 0.0000006, c: 0.00015 },
    rebuild: { fixedMs: 5, a: 0.0006, b: 0.0000012, c: 0.0002 },
  },
};

export function loadCalibration() {
  try {
    const raw = readFileSync(join(HERE, 'cost-calibration.json'), 'utf8');
    const cal = JSON.parse(raw);
    if (!cal || !cal.kinds) throw new Error('bad calibration');
    return cal;
  } catch {
    return FALLBACK_CALIBRATION;
  }
}

export const CALIBRATION = loadCalibration();
export const MODEL_MARGIN = Number(CALIBRATION.margin ?? 0.2);
export const FOREGROUND_BUDGET_MS = Number(CALIBRATION.foregroundBudgetMs ?? 1000);

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * 由表结构估计平均行宽（字节）。口径与标定脚本一致：
 * 文本列按平均长度（未知用 defaultTextBytes），数值/REAL 按 8 字节，
 * 再加 16 字节 rowid/行头与整行开销。
 *
 * 生产环境更推荐传实测 avgRowBytes（`SELECT AVG(LENGTH(...))` 一次便宜扫描），
 * 结构估计只用于迁移前的粗略规划。
 *
 * @param {Array<{name:string,type?:string}>} columns
 * @param {{avgLengths?:Record<string,number>, defaultTextBytes?:number}} [stats]
 */
export function estimateRowWidth(columns = [], stats = {}) {
  const avgLengths = stats.avgLengths ?? {};
  const defaultTextBytes = stats.defaultTextBytes ?? 48;
  let width = 16;
  for (const col of columns) {
    const type = String(col.type ?? '').toUpperCase();
    if (type.includes('INT')) width += 8;
    else if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB') || type.includes('NUM')) width += 8;
    else if (type.includes('BLOB')) width += avgLengths[col.name] ?? defaultTextBytes;
    else width += avgLengths[col.name] ?? defaultTextBytes; // TEXT / 未知类型
  }
  return Math.round(width);
}

function kindCoeffs(kind, calibration) {
  const k = calibration?.kinds?.[kind];
  if (!k) throw new Error(`未知的迁移耗时 kind: ${kind}（可用：${Object.keys(calibration.kinds ?? {}).join(', ')}）`);
  return k;
}

/** 单条记录的迁移耗时（毫秒/行）。 */
export function perRowMs(kind, widthBytes, indexCount = 0, calibration = CALIBRATION, deviceScale = 1) {
  const k = kindCoeffs(kind, calibration);
  const w = Math.max(0, Number(widthBytes) || 0);
  const i = Math.max(0, Number(indexCount) || 0);
  return deviceScale * (Number(k.a) + Number(k.b) * w + Number(k.c) * i);
}

/**
 * 估计单个迁移版本的耗时（毫秒）。
 *
 * @param {{kind:string, rows?:number, widthBytes?:number, indexes?:number, table?:string}} cost
 *   kind: instant_add | backfill | backfill_indexed | create_index | rebuild
 *   rows/widthBytes/indexes 可直接给；也可通过 table 从 tableStats 取。
 * @param {Record<string,{rowCount?:number,avgRowBytes?:number}>|{rowCount?:number,avgRowBytes?:number}} [tableStats]
 *   按表名的统计，或单表统计。
 * @param {object} [calibration]
 * @param {number} [deviceScale] 真机探针系数（见 deviceScaleFromProbe）
 */
export function estimateMigrationMs(cost, tableStats = {}, calibration = CALIBRATION, deviceScale = 1) {
  if (!cost || !cost.kind) throw new Error('cost.kind 必填');
  const k = kindCoeffs(cost.kind, calibration);
  const byTable = cost.table ? tableStats?.[cost.table] : undefined;
  const n = Math.max(0, Number(cost.rows ?? byTable?.rowCount ?? tableStats.rowCount ?? 0) || 0);
  const w = Math.max(0, Number(cost.widthBytes ?? byTable?.avgRowBytes ?? tableStats.avgRowBytes ?? 0) || 0);
  const i = Math.max(0, Number(cost.indexes ?? 0) || 0);
  const raw = Number(k.fixedMs ?? 0) + n * (Number(k.a) + Number(k.b) * w + Number(k.c) * i);
  return round3(deviceScale * raw);
}

/** 单个迁移版本的成本描述可以是一条 cost spec，也可以是多条（一个版本内
 *  「加列 + 建索引 + 回填」各驱动项分别计时后求和）。 */
export function estimateCost(cost, tableStats = {}, calibration = CALIBRATION, deviceScale = 1) {
  if (Array.isArray(cost)) {
    return round3(
      cost.reduce((sum, c) => sum + estimateMigrationMs(c, tableStats, calibration, deviceScale), 0),
    );
  }
  return estimateMigrationMs(cost, tableStats, calibration, deviceScale);
}

/** 估计整条升级计划（多个版本顺序执行）的总耗时。 */
export function estimatePlanMs(planCosts, tableStats = {}, calibration = CALIBRATION, deviceScale = 1) {
  return round3(
    (Array.isArray(planCosts) ? planCosts : []).reduce(
      (sum, c) => sum + estimateCost(c, tableStats, calibration, deviceScale),
      0,
    ),
  );
}

/** 耗时上界：点估计加 20% 标定裕量（误差要求两成以内的保守边界）。 */
export function upperBoundMs(estimateMs, margin = MODEL_MARGIN) {
  return round3(Number(estimateMs) * (1 + margin));
}

/**
 * 前台/后台决策：以上界与前台预算比较。
 * 上界都落在预算内 -> 前台启动闪屏即可；否则 -> 后台 worker + 进度条。
 *
 * @param {{estimateMs:number, upperMs?:number, budgetMs?:number}} input
 */
export function decideExecutionMode({ estimateMs, upperMs, budgetMs = FOREGROUND_BUDGET_MS } = {}) {
  const est = Number(estimateMs);
  if (!Number.isFinite(est) || est < 0) throw new Error('estimateMs 必须是非负数字');
  const budget = Number(budgetMs);
  if (!(budget > 0)) throw new Error('budgetMs 必须是正数');
  const upper = upperMs === undefined ? upperBoundMs(est) : Number(upperMs);
  if (upper <= budget) {
    return {
      mode: 'foreground',
      estimateMs: round3(est),
      upperMs: round3(upper),
      budgetMs: budget,
      reason: `耗时上界 ${upper.toFixed(0)}ms ≤ 前台预算 ${budget}ms，启动页内同步迁移`,
    };
  }
  return {
    mode: 'background',
    estimateMs: round3(est),
    upperMs: round3(upper),
    budgetMs: budget,
    reason: `耗时上界 ${upper.toFixed(0)}ms > 前台预算 ${budget}ms，放后台线程迁移并上报进度`,
  };
}

/**
 * 真机标定 deviceScale：在真机上跑一次探针负载（默认 create_index,
 * N=2000, W≈303, I=1），把实测毫秒传进来。
 * deviceScale = 真机探针耗时 / 参考机探针预测耗时；之后所有估计乘它。
 */
export function deviceScaleFromProbe(measuredProbeMs, calibration = CALIBRATION) {
  const ref = Number(calibration?.probe?.referenceMs);
  if (!(ref > 0)) throw new Error('calibration.probe.referenceMs 缺失');
  const measured = Number(measuredProbeMs);
  if (!(measured > 0)) throw new Error('measuredProbeMs 必须是正数');
  return measured / ref;
}

/** 一步到位：对计划里每个版本算耗时并给出执行模式决策。 */
export function planExecution(planCosts, tableStats = {}, options = {}) {
  const calibration = options.calibration ?? CALIBRATION;
  const deviceScale = Number(options.deviceScale ?? 1);
  const margin = Number(options.margin ?? calibration.margin ?? MODEL_MARGIN);
  const budgetMs = Number(options.budgetMs ?? calibration.foregroundBudgetMs ?? FOREGROUND_BUDGET_MS);
  const items = (Array.isArray(planCosts) ? planCosts : []).map((c) => ({
    version: c.version,
    name: c.name,
    estimateMs: estimateCost(c.cost ?? c, tableStats, calibration, deviceScale),
  }));
  const estimateMs = round3(items.reduce((s, x) => s + x.estimateMs, 0));
  const upperMs = upperBoundMs(estimateMs, margin);
  const decision = decideExecutionMode({ estimateMs, upperMs, budgetMs });
  return { items, estimateMs, upperMs, margin, ...decision };
}
