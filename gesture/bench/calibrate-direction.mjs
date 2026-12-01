#!/usr/bin/env node
// 方向阈值标定脚本（无第三方依赖，node gesture/bench/calibrate-direction.mjs 运行）。
//
// 做的事：
//   1. 用固定种子生成 矮/中/高 三个项高层、横向/纵向/抖动 三个总体的手势样本；
//   2. 在比值网格 R=|dx|/|dy| 上算「横向误判率曲线」和「纵向误判率曲线」，
//      求两条曲线的交叉点（相邻网格线性插值）作为判定比值 R*；
//   3. 用抖动总体行程的 1-1/N 分位标定最小位移 D*（误触发上界 ≈ 1/N）；
//   4. 按项高分层各求一次交叉点，验证归一化口径下阈值跨项高稳定；
//   5. 用另一个种子的留出总体评估最终规则；
//   6. 把常数写入 src/direction-calibration.json（模块运行时常量与它同源），
//      完整曲线/证据写入 bench/calibration-results.json。
//
// 重复运行结果逐字节一致（确定性 PRNG + 确定性算法），题目要求「重放两次同样判定」。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calibrateDirection,
  CALIBRATED_RATIO_THRESHOLD,
  CALIBRATED_MIN_DISPLACEMENT,
} from '../src/gesture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GESTURE_DIR = join(HERE, '..');

const report = calibrateDirection();
const { constants, crossing, sampleBound, minDisplacementCalibration, heightStrata, validation } = report;

// 运行时常量必须与本次标定一致（gesture.mjs 模块加载时用同一算法标定）。
if (constants.ratioThreshold !== CALIBRATED_RATIO_THRESHOLD
  || constants.minDisplacement !== CALIBRATED_MIN_DISPLACEMENT) {
  console.error('标定常数与 gesture.mjs 导出常量不一致，拒绝写文件。');
  process.exit(1);
}

const calibrationJson = {
  schemaVersion: 1,
  generatedBy: 'gesture/bench/calibrate-direction.mjs',
  method: report.method,
  seed: report.seed,
  tolerance: report.tolerance,
  constants: {
    ratioThreshold: constants.ratioThreshold, // 判定比值 R*（交叉点）
    minDisplacement: constants.minDisplacement, // 最小位移 D*（px，抖动噪声地板）
    itemHeight: constants.itemHeight, // 标定参考项高
  },
  crossing: {
    ratio: crossing.ratio,
    errorRate: Number(crossing.errorRate.toFixed(6)),
    horizontalError: Number(crossing.horizontalError?.toFixed(6) ?? crossing.errorRate.toFixed(6)),
    verticalError: Number(crossing.verticalError?.toFixed(6) ?? crossing.errorRate.toFixed(6)),
    interpolated: crossing.interpolated,
    gridStep: crossing.gridStep,
  },
  misjudgmentBound: sampleBound,
  minDisplacementCalibration: {
    quantile: Number(minDisplacementCalibration.quantile.toFixed(3)),
    sampleCount: minDisplacementCalibration.sampleCount,
    bound: minDisplacementCalibration.bound,
    achievedFalseTriggerRate: Number(minDisplacementCalibration.achievedFalseTriggerRate.toFixed(6)),
  },
  heightStrata: heightStrata.map((s) => ({
    itemHeight: s.itemHeight,
    crossingRatio: s.crossingRatio,
    crossingErrorRate: Number(s.crossingErrorRate.toFixed(6)),
  })),
  stratumCrossingSpread: report.stratumCrossingSpread,
  heldOutValidation: {
    seed: report.validationSeed,
    horizontalMisjudgmentRate: Number(validation.horizontalMisjudgmentRate.toFixed(6)),
    verticalMisjudgmentRate: Number(validation.verticalMisjudgmentRate.toFixed(6)),
    jitterFalseTriggerRate: Number(validation.jitterFalseTriggerRate.toFixed(6)),
  },
};

mkdirSync(join(GESTURE_DIR, 'src'), { recursive: true });
writeFileSync(
  join(GESTURE_DIR, 'src', 'direction-calibration.json'),
  `${JSON.stringify(calibrationJson, null, 2)}\n`,
);
writeFileSync(
  join(HERE, 'calibration-results.json'),
  `${JSON.stringify(report, null, 2)}\n`,
);

console.log('== 方向阈值标定结果（确定性，可重放）==');
console.log(`判定比值 R* = ${constants.ratioThreshold}  (q = |dx|/|dy|, q >= R* 判横向)`);
console.log(`最小位移 D* = ${constants.minDisplacement} px  (总行程 hypot(dx,dy) 低于此值不锁方向)`);
console.log(`交叉点误差率 ≈ ${(crossing.errorRate * 100).toFixed(2)}% `
  + `(横向误判 ${(crossing.horizontalError * 100).toFixed(2)}% / 纵向误判 ${(crossing.verticalError * 100).toFixed(2)}%)`);
console.log(`误判率上界 1/N = ${sampleBound.bound.toExponential(2)} (N=${sampleBound.gestureSamples})，`
  + `目标 ${sampleBound.targetBound}，${sampleBound.sufficient ? '已压下' : '未达标'}`);
console.log('项高分层交叉点：');
for (const s of heightStrata) {
  console.log(`  H=${String(s.itemHeight).padStart(3)}px -> R*=${s.crossingRatio} `
    + `(交叉误差 ${(s.crossingErrorRate * 100).toFixed(2)}%)`);
}
console.log(`分层交叉点极差 = ${report.stratumCrossingSpread}（归一化后跨项高稳定）`);
console.log(`留出验证：横向误判 ${(validation.horizontalMisjudgmentRate * 100).toFixed(2)}%，`
  + `纵向误判 ${(validation.verticalMisjudgmentRate * 100).toFixed(2)}%，`
  + `抖动误触发 ${(validation.jitterFalseTriggerRate * 100).toFixed(2)}%`);
console.log('已写入 gesture/src/direction-calibration.json 与 gesture/bench/calibration-results.json');
