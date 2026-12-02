// 把 bench 场景引擎的全部 conformance 检查纳入 `node --test`，
// 保证文档/JSON 里声称的三个结论在 CI 自检中始终成立。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDialogScenario } from '../src/scenario.mjs';

test('dialog 端到端场景：15 项检查全部通过', async () => {
  const result = await runDialogScenario();
  const failed = result.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `失败的检查: ${failed.map((c) => c.name).join(', ')}`);
  assert.equal(result.pass, true);
});

test('三个结论的关键数值与结构', async () => {
  const r = await runDialogScenario();
  assert.equal(r.spec.perceivedFeedbackMs, 100);
  assert.equal(r.spec.backPaths, 2);
  // 本地提交分位数远低于 100ms 预算（用 P99 判定，避免调度抖动误报）
  assert.ok(r.timing.medianMs <= 100);
  assert.ok(r.timing.p99Ms <= 100);
  assert.equal(r.timing.allWithinBudget, true);
  // 重放确定性
  assert.equal(r.replay.identicalSnapshot, true);
  assert.equal(r.replay.identicalEventLog, true);
  assert.equal(r.replay.logReplayMatchesSnapshot, true);
  // 两条返回路径 + 旧实现复现 + 竞争幂等
  assert.equal(r.back.length, 4);
  assert.equal(r.back[0].firstPress.action, 'close_dialog');
  assert.equal(r.back[1].firstPress.action, 'system_close_dialog');
  assert.equal(r.back[2].dialogStillOpen, true);
  assert.equal(r.back[3].reportSends, 1);
  // 选型
  assert.equal(r.strategyChoice.chosen, 'custom-overlay');
  assert.equal(r.strategyBare.chosen, 'native');
});
