import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseDialogStrategy,
  scoreStrategies,
  residualConsistencyCost,
  chooseModality,
  STRATEGY_SCORES,
  SAFEGUARD_MITIGATION,
} from '../src/choice.mjs';

test('两条路线都在两个维度上各算一次分，数值在 [0,1]', () => {
  const { rows, budget } = scoreStrategies();
  assert.equal(budget, 0.35);
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.ok(r.consistencyCost >= 0 && r.consistencyCost <= 1);
    assert.ok(r.residualConsistencyCost >= 0 && r.residualConsistencyCost <= 1);
    assert.ok(r.customizationFreedom >= 0 && r.customizationFreedom <= 1);
  }
  const native = rows.find((r) => r.id === 'native');
  const custom = rows.find((r) => r.id === 'custom-overlay');
  assert.equal(native.consistencyCost, STRATEGY_SCORES.native.rawConsistencyCost);
  assert.ok(native.customizationFreedom < custom.customizationFreedom);
  assert.ok(native.consistencyCost < custom.consistencyCost); // 原生一致性成本更低
});

test('默认兜底齐全时：自绘残余成本被压到预算内，按自由度选自绘', () => {
  const r = chooseDialogStrategy();
  assert.equal(r.chosen, 'custom-overlay');
  assert.deepEqual(r.ranked, ['custom-overlay', 'native']);
  const custom = r.rows.find((x) => x.id === 'custom-overlay');
  assert.equal(custom.feasible, true);
  // 0.85 - (0.18+0.30+0.22+0.12+0.08) = -0.05 → 封底 0
  assert.equal(custom.residualConsistencyCost, 0);
  assert.equal(residualConsistencyCost('native'), 0.15);
  // 每项措施的减分都有明确定义
  const totalMitigation = Object.values(SAFEGUARD_MITIGATION).reduce((s, m) => s + m.reduction, 0);
  assert.equal(Math.round(totalMitigation * 100) / 100, 0.9);
});

test('不应用任何兜底措施时：自绘超预算出局，规则改选原生', () => {
  const r = chooseDialogStrategy({ safeguardsFor: () => [] });
  assert.equal(r.chosen, 'native');
  const custom = r.rows.find((x) => x.id === 'custom-overlay');
  assert.equal(custom.residualConsistencyCost, 0.85);
  assert.equal(custom.feasible, false);
  const native = r.rows.find((x) => x.id === 'native');
  assert.equal(native.feasible, true);
  assert.equal(r.feasibleCount, 1);
  assert.equal(r.noFeasible, false);
});

test('预算苛刻到两条都不达标：仍按排序给推荐并标记 noFeasible', () => {
  const r = chooseDialogStrategy({ budget: -1 });
  assert.equal(r.noFeasible, true);
  assert.equal(r.feasibleCount, 0);
  // 排序规则不变：自由度高的自绘仍排第一
  assert.equal(r.chosen, 'custom-overlay');
});

test('未知路线抛错', () => {
  assert.throws(() => residualConsistencyCost('hologram'), /unknown strategy/);
});

test('模态/非模态选择规则', () => {
  assert.equal(chooseModality({ requiresDecision: true }).modality, 'modal');
  assert.equal(chooseModality({ destructive: true }).modality, 'modal');
  assert.equal(chooseModality({ blocking: true }).modality, 'modal');
  const info = chooseModality({ requiresDecision: false });
  assert.equal(info.modality, 'non-modal');
  assert.equal(info.blocksUnderlying, false);
  const decision = chooseModality({ requiresDecision: true });
  assert.equal(decision.backDismissGuaranteed, true);
  assert.ok(decision.risk.includes('被困'));
});
