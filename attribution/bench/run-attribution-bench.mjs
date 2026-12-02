#!/usr/bin/env node
// 归因基准 CLI：跑确定性测算 → 写 artifacts/attribution-results.json → 打印摘要与硬自检。
// 任一硬门限失败以退出码 1 结束（verify.sh 据此判定）。
// 重复运行产物字节一致（结果核心不含时钟/随机）。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBenchmark } from './benchmark.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const outPath = resolve(repoRoot, 'artifacts', 'attribution-results.json');

const result = runBenchmark();
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');

const c = result.conclusions;
console.log('== 归因基准结果 ==');
console.log(`主种子 ${result.meta.mainSeed} | 事件: ${result.datasetCounts.clicks} clicks / ${result.datasetCounts.installs} installs`);
console.log('结论1 指纹组成: 四元组(精确机型 + 系统主.次版本 + 物理分辨率 + /24 IP段)，匹配另加时间门限');
console.log(`结论2 时间阈值 P90 = ${c.timeThreshold.thresholdMinutes} 分钟 (${c.timeThreshold.thresholdMs} ms)，样本 ${c.timeThreshold.sampleCount}`);
console.log('结论3 重复点击规则: 最后一次点击归因 (clickTs desc, clickId asc)');
console.log('');
for (const [name, m] of Object.entries(result.methods)) {
  if (!m.campaign) continue;
  const x = m.campaign;
  console.log(`方法 ${name.padEnd(16)} 覆盖 ${(x.coverage * 100).toFixed(1)}%  准确率 ${(x.accuracy * 100).toFixed(1)}%  (归因 ${x.attributed}/${x.total}, 错 ${x.wrong})`);
}
const b = result.methods.baselines;
console.log(`基线 朴素最近无门限   覆盖 ${(b.naiveLastNoGate.coverage * 100).toFixed(1)}%  准确率 ${(b.naiveLastNoGate.accuracy * 100).toFixed(1)}%`);
console.log(`基线 旧唯一候选       归因 ${b.legacyUniqueKey.attributed} (歧义即放弃)`);
console.log(`选型: ${result.ranking.winner}  (Pareto: ${result.ranking.paretoFrontier.join(', ')})`);
console.log(`重放: identical=${result.replay.identical} sha256=${result.replay.canonicalSha256.slice(0, 16)}…`);
const d = result.robustness.maxRelativeDeviation;
console.log(`多种子最大漂移: 阈值 ${(d.thresholdMinutes * 100).toFixed(1)}% / 覆盖 ${(d.fingerprintCoverage * 100).toFixed(1)}% / 准确 ${(d.fingerprintAccuracy * 100).toFixed(1)}% (上限 20%)`);
console.log('');
console.log('硬自检:');
for (const [k, v] of Object.entries(result.gates)) console.log(`  ${v ? 'PASS' : 'FAIL'}  ${k}`);
console.log(`\n结果已写入 ${outPath}`);

if (!result.allPass) {
  console.error('\n归因基准存在未通过的硬自检，详见 artifacts/attribution-results.json 的 gates。');
  process.exit(1);
}
console.log('attribution bench: 全部通过');
