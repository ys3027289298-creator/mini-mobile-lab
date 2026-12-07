// 实验复盘端到端标定脚本：跑 runExperimentAnalysis，打印中文报告，
// 并把完整结果写入 experiment/bench/analysis-results.json。
// 运行：node experiment/bench/run-analysis.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runExperimentAnalysis, formatReport } from '../src/analysis.mjs';

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(here, { recursive: true });

const report = runExperimentAnalysis();
const text = formatReport(report);
console.log(text);

writeFileSync(join(here, 'analysis-results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(`\n[bench] 结果已写入 ${join(here, 'analysis-results.json')}`);

if (!report.conclusion.allChecksPass) {
  console.error('[bench] 场景校验未全部通过：', JSON.stringify(report.conclusion.checks, null, 2));
  process.exit(1);
}
