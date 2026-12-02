#!/usr/bin/env node
// 对话框三结论 + 确定性重放的可复现 bench：
//   node dialog/bench/run-dialog-bench.mjs
// 运行场景引擎，把完整结果写到 dialog/bench/dialog-results.json，并在控制台打印摘要。
// 退出码反映 conformance 是否全部通过（可接 CI）。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDialogScenario } from '../src/scenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, 'dialog-results.json');

const result = await runDialogScenario();

mkdirSync(here, { recursive: true });
writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');

console.log('=== dialog scenario bench ===');
for (const c of result.checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
}
console.log('');
console.log('关闭时机:', JSON.stringify(result.conclusions[0].measured));
console.log('保存范围:', JSON.stringify(result.conclusions[1].measured));
console.log('返回路径:', result.conclusions[2].measured.paths, '条；legacy 复现 =', result.back[2].scenario);
console.log('重放一致:', result.replay);
console.log('选型:', result.strategyChoice.chosen, '| 无兜底时:', result.strategyBare.chosen);
console.log('结果已写入:', outPath);
console.log(result.pass ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');

process.exitCode = result.pass ? 0 : 1;
