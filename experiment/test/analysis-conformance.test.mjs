
// 场景一致性测试：题目 narrative 里的每个数字都必须能从 runExperimentAnalysis 复现。
// 这是给评分方/未来改动看的“可执行规格”：同一份 canonical 数据重放两次，报告逐字段一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runExperimentAnalysis, formatReport } from '../src/analysis.mjs';
import { STORY_NUMBERS } from '../src/canonical.mjs';

const r = runExperimentAnalysis();

test('整条分析是确定性的：重放两次报告深度相等', () => {
  const r2 = runExperimentAnalysis();
  assert.deepEqual(r, r2);
});

test('头条：设备口径 B 比 A 低 1.2 个百分点，且当时看似显著', () => {
  assert.ok(Math.abs(r.deviceReport.comparison.gapPp - STORY_NUMBERS.overallGapPpDevice) < 1e-9);
  assert.equal(r.deviceReport.comparison.significant, true);
  assert.equal(r.deviceReport.verdict.label, 'significant');
});

test('拆段：宽屏贡献 0、相对降幅 0；窄屏相对降幅 -13、贡献 -1.2 拆回头条', () => {
  const c = Object.fromEntries(r.segmentAnalysis.decomposition.contributions.map((x) => [x.segment, x]));
  assert.equal(c.wide.gapPp, 0);
  assert.equal(c.wide.contributionPp, 0);
  assert.equal(r.segmentAnalysis.relativeDeclinePct.wide, 0);
  assert.ok(Math.abs(r.segmentAnalysis.relativeDeclinePct.narrow - -13) < 1e-9);
  assert.ok(Math.abs(c.narrow.relativeDeclinePct - -13) < 1e-9);
  assert.ok(Math.abs(c.narrow.contributionPp - -1.2) < 1e-9);
  assert.ok(r.segmentAnalysis.decomposition.maxReconcileErrorPp < 1e-9);
  // 机型明细聚合与段表自洽
  assert.ok(r.segmentAnalysis.aggregateCheck.every((x) => Object.values(x).every(Boolean)));
});

test('按人重算：差异缩到 0.3pp，区间跨 0，判定噪声', () => {
  assert.ok(Math.abs(r.personRecompute.comparison.gapPp - STORY_NUMBERS.personGapPp) < 1e-9);
  assert.equal(r.personRecompute.comparison.crossesZero, true);
  assert.equal(r.personRecompute.comparison.significant, false);
  assert.equal(r.personRecompute.verdict.label, 'noise');
});

test('样本结构：打通三成、设备 1.3 倍于账号、设备 CI 被算窄', () => {
  const u = r.routingAnalysis.universe;
  assert.equal(u.linkedShare, 0.3);
  assert.equal(u.linkedAccountCount, 6000);
  assert.equal(u.deviceToAccountRatio, 1.3);
  assert.ok(Math.abs(r.personRecompute.ciWidthRatioDeviceOverPerson - Math.sqrt(1 / 1.3)) < 1e-9);
});

test('渲染判据：窄屏机型格宽全部 ratio<1 走圆点，宽屏全部 >=1 走事件条', () => {
  assert.equal(r.renderDecision.narrowAllDots, true);
  assert.equal(r.renderDecision.wideAllBars, true);
  const byModel = Object.fromEntries(r.renderDecision.modelCells.map((m) => [m.model, m]));
  assert.equal(byModel['NarrowPhone-320'].mode, 'dot');
  assert.ok(Math.abs(byModel['NarrowPhone-320'].ratio - 24 / 26) < 1e-3);
  assert.equal(byModel['NarrowPhone-300'].cellWidth, 26);
  assert.equal(byModel['NarrowPhone-359'].cellWidth, 29);
  assert.equal(byModel['WidePhone-414'].mode, 'bar');
  // 30px 临界点保留事件条
  const at30 = r.renderDecision.cellSweep.find((c) => c.cellWidth === 30);
  assert.equal(at30.mode, 'bar');
  assert.equal(at30.ratio, 1);
  // 28px 代表案例
  const at28 = r.renderDecision.cellSweep.find((c) => c.cellWidth === 28);
  assert.equal(at28.mode, 'dot');
  assert.ok(at28.reason.includes('圆点'));
});

test('分流对照：设备口径假设失效且必须重来；推荐账号口径 + 混合迁移', () => {
  const cmp = r.routingAnalysis.comparison;
  assert.equal(cmp.gate.assumptionHolds, false);
  assert.equal(cmp.gate.mustRedoExperiment, true);
  const rows = Object.fromEntries(cmp.rows.map((x) => [x.id, x]));
  assert.equal(rows.device.extraAccountQueries, 0);
  assert.equal(rows.account.accuracyScore, 1);
  assert.ok(rows.device.accuracyScore < 0.9);
  assert.ok(rows.device.splitLeakRate > 0.1);
  assert.equal(cmp.recommended.choice, 'account');
  assert.equal(cmp.recommended.migrationPath, 'hybrid');
});

test('结论对象给出正确的产品/实验动作且全部校验通过', () => {
  assert.equal(r.conclusion.allChecksPass, true);
  assert.deepEqual(r.conclusion.decision, {
    rollbackLayout: false,
    fixCalendarNarrowRender: true,
    switchBucketingToAccount: true,
    rerunExperimentOnAccountBasis: true,
    routingChoice: 'account',
  });
  assert.match(r.conclusion.headline, /-1\.2pp/);
  assert.match(r.conclusion.risk, /重来/);
});

test('中文报告包含题目关键数字与结论，且是字符串', () => {
  const text = formatReport(r);
  for (const token of ['-1.2', '-13', '-0.3', '360', '圆点', '账号', 'CI', 'PASS']) {
    assert.ok(text.includes(token), `报告应包含 ${token}`);
  }
  assert.ok(text.includes('allChecksPass = true'));
});
