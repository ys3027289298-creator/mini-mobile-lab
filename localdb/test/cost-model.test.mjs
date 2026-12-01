
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CALIBRATION,
  estimateRowWidth,
  perRowMs,
  estimateMigrationMs,
  estimateCost,
  estimatePlanMs,
  upperBoundMs,
  decideExecutionMode,
  deviceScaleFromProbe,
  planExecution,
} from '../src/cost-model.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH_RESULTS = join(HERE, '..', 'bench', 'calibration-results.json');

const fakeCal = {
  margin: 0.2,
  foregroundBudgetMs: 1000,
  probe: { referenceMs: 10 },
  kinds: {
    widget: { fixedMs: 2, a: 0.01, b: 0.0001, c: 0.002 },
  },
};

test('单条耗时 = a + b·W + c·I，系数按 kind 取', () => {
  // 0.01 + 0.0001*100 + 0.002*2 = 0.024 ms/行
  assert.ok(Math.abs(perRowMs('widget', 100, 2, fakeCal) - 0.024) < 1e-12);
  assert.ok(perRowMs('widget', 200, 2, fakeCal) > perRowMs('widget', 100, 2, fakeCal));
  assert.ok(perRowMs('widget', 100, 3, fakeCal) > perRowMs('widget', 100, 2, fakeCal));
  assert.throws(() => perRowMs('nope', 1, 0, fakeCal), /未知的迁移耗时 kind/);
});

test('单版本估计 = F + N·t_row，并支持表统计与 deviceScale', () => {
  assert.equal(estimateMigrationMs({ kind: 'widget', rows: 1000, widthBytes: 100, indexes: 2 }, {}, fakeCal), 26);
  const stats = { t: { rowCount: 500, avgRowBytes: 40 } };
  const viaTable = estimateMigrationMs({ kind: 'widget', table: 't', indexes: 1 }, stats, fakeCal);
  // F=2 + 500*(0.01 + 0.0001*40 + 0.002*1)=2 + 500*0.016 = 10
  assert.equal(viaTable, 10);
  // deviceScale 作用于整个估计（含固定开销 F）：3 × (F=2 + 100 行 × 0.01) = 9
  assert.equal(estimateMigrationMs({ kind: 'widget', rows: 100, widthBytes: 0, indexes: 0 }, {}, fakeCal, 3), 9);
});

test('一个版本的多步成本（数组）求和；计划总耗时求和', () => {
  const cost = [{ kind: 'widget', rows: 10, widthBytes: 0, indexes: 0 }, { kind: 'widget', rows: 10, widthBytes: 0, indexes: 0 }];
  assert.equal(estimateCost(cost, {}, fakeCal), 2 * estimateMigrationMs(cost[0], {}, fakeCal));
  assert.equal(estimatePlanMs([cost[0], cost[0]], {}, fakeCal), 2 * estimateMigrationMs(cost[0], {}, fakeCal));
});

test('行宽估计口径与标定脚本一致（文本平均长度 + 数值列 + 16 行头）', () => {
  const w = estimateRowWidth(
    [
      { name: 'id', type: 'INTEGER' },
      { name: 'kind', type: 'TEXT' },
      { name: 'payload', type: 'TEXT' },
      { name: 'created_at', type: 'INTEGER' },
    ],
    { avgLengths: { kind: 6, payload: 256 } },
  );
  // 16 + 8(id) + 6(kind) + 256(payload) + 8(created_at) = 294
  assert.equal(w, 294);
  assert.ok(estimateRowWidth([{ name: 'p', type: 'TEXT' }], { defaultTextBytes: 64 }) === 16 + 64);
});

test('耗时上界 = 估计 × (1+margin)，默认两成', () => {
  assert.equal(upperBoundMs(100, 0.2), 120);
  assert.equal(upperBoundMs(100), 120);
});

test('前台/后台决策：上界对预算；默认预算 1000ms', () => {
  const fg = decideExecutionMode({ estimateMs: 100, budgetMs: 1000 });
  assert.equal(fg.mode, 'foreground');
  assert.equal(fg.upperMs, 120);
  const bg = decideExecutionMode({ estimateMs: 10000, budgetMs: 1000 });
  assert.equal(bg.mode, 'background');
  assert.match(bg.reason, /后台/);
  assert.throws(() => decideExecutionMode({ estimateMs: -1 }), /非负/);
  assert.throws(() => decideExecutionMode({ estimateMs: 1, budgetMs: 0 }), /正数/);
});

test('真机探针 -> deviceScale', () => {
  assert.equal(deviceScaleFromProbe(150, fakeCal), 15);
  assert.throws(() => deviceScaleFromProbe(0, fakeCal), /正数/);
});

test('planExecution 输出每版本估计与统一决策', () => {
  const plan = [
    { version: 1, name: 'a', cost: { kind: 'widget', rows: 100, widthBytes: 100, indexes: 1 } },
    { version: 2, name: 'b', cost: [{ kind: 'widget', rows: 100, widthBytes: 100, indexes: 1 }] },
  ];
  const out = planExecution(plan, {}, { calibration: fakeCal, budgetMs: 1000 });
  assert.equal(out.items.length, 2);
  assert.ok(out.estimateMs > 0);
  assert.ok(out.upperMs >= out.estimateMs);
  assert.equal(out.mode, 'foreground');
  const slow = planExecution(plan, {}, { calibration: fakeCal, deviceScale: 100, budgetMs: 1000 });
  assert.equal(slow.mode, 'background');
});

// ---- 真实 SQLite 标定证据：JS 模型必须在留出测量点上满足两成契约 ----------

test('标定系数存在且非负、探针参考值为正', () => {
  assert.ok(CALIBRATION.kinds, 'cost-calibration.json 已由 bench 生成');
  for (const [kind, k] of Object.entries(CALIBRATION.kinds)) {
    for (const field of ['fixedMs', 'a', 'b', 'c']) {
      assert.ok(Number.isFinite(k[field]) && k[field] >= 0, `${kind}.${field} 非负有限`);
    }
  }
  assert.ok(CALIBRATION.probe.referenceMs > 0);
  assert.equal(CALIBRATION.margin, 0.2);
});

test('JS 模型对真实 SQLite 留出测量点的估计误差 ≤ 20%（材料样本）', () => {
  const results = JSON.parse(readFileSync(BENCH_RESULTS, 'utf8'));
  const contract = results.calibration.contract ?? CALIBRATION.contract;
  assert.ok(results.validation?.length > 0);
  let material = 0;
  for (const row of results.validation) {
    // 用 JS 实现、随包系数重新算一遍，而不是直接信 Python 写的 predictedMs
    const pred = estimateMigrationMs(
      { kind: row.kind, rows: row.N, widthBytes: row.W, indexes: row.I },
      {},
      CALIBRATION,
      1,
    );
    const measured = row.measuredMs;
    const isMaterial = Math.max(measured, pred) >= contract.materialMs;
    if (isMaterial) {
      material++;
      const rel = Math.abs(measured - pred) / pred;
      assert.ok(
        rel <= contract.margin + 1e-6,
        `[${row.scenario} N=${row.N} W=${Math.round(row.W)} I=${row.I}] ` +
          `实测 ${measured}ms vs JS 预测 ${pred.toFixed(2)}ms，误差 ${(rel * 100).toFixed(1)}% > 20%`,
      );
      // 两成上界必须覆盖实测高侧
      assert.ok(
        measured <= upperBoundMs(pred, contract.margin) * 1.001,
        `[${row.scenario}] 实测 ${measured} 超出上界 ${upperBoundMs(pred, contract.margin)}`,
      );
    } else {
      const absErr = Math.abs(measured - pred);
      assert.ok(
        absErr <= contract.noiseAbsMs + 1e-6,
        `[${row.scenario}] 噪声样本绝对误差 ${absErr.toFixed(2)}ms > ${contract.noiseAbsMs}`,
      );
    }
  }
  // 标定脚本自身的门控结论必须是全通过、材料样本最大误差 ≤ 20%
  assert.equal(results.summary.allWithinContract, true, 'bench 门控未全部通过');
  assert.ok(
    results.summary.maxRelErrorMaterial <= contract.margin + 1e-9,
    `材料样本最大误差 ${results.summary.maxRelErrorMaterial} 超过 ${contract.margin}`,
  );
  assert.ok(material >= 8, `材料性验证样本应足够多，实际 ${material}`);
});

test('产品场景：几千~上万条宽表在参考机为前台量级，低端机 scale 后转后台', () => {
  const stats = { op_record: { rowCount: 8000, avgRowBytes: 1072 } };
  const costs = [
    { version: 2, name: 'v2', cost: [{ kind: 'instant_add', table: 'op_record' }, { kind: 'create_index', table: 'op_record', indexes: 1 }] },
    { version: 3, name: 'v3', cost: [{ kind: 'instant_add', table: 'op_record' }, { kind: 'backfill', table: 'op_record' }] },
    { version: 4, name: 'v4', cost: { kind: 'rebuild', table: 'op_record', indexes: 3 } },
  ];
  const ref = planExecution(costs, stats, { budgetMs: 1000 });
  assert.ok(ref.estimateMs > 0);
  assert.equal(ref.mode, 'foreground', `参考机估计 ${ref.estimateMs}ms 上界 ${ref.upperMs}ms`);
  // 低端机弱核+闪存约为参考机 30 倍慢：上界越过 1s 前台预算 -> 后台
  const lowEnd = planExecution(costs, stats, { deviceScale: 30, budgetMs: 1000 });
  assert.equal(lowEnd.mode, 'background', `低端机估计 ${lowEnd.estimateMs}ms 上界 ${lowEnd.upperMs}ms`);
});
