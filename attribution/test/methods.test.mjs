import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attributeBySystemSource, evaluateAttribution, compareMethods, weightSensitivity,
} from '../src/methods.mjs';

const installs = [
  { id: 'i1', ts: 1, population: 'campaign', trueChannel: 'ch-a', systemSource: 'google_play_referrer', systemChannel: 'ch-a' },
  { id: 'i2', ts: 2, population: 'campaign', trueChannel: 'ch-b', systemSource: 'google_play_referrer', systemChannel: 'ch-b' },
  { id: 'i3', ts: 3, population: 'campaign', trueChannel: 'ch-a', systemSource: null, systemChannel: null },
  { id: 'i4', ts: 4, population: 'organic', trueChannel: null, systemSource: null, systemChannel: null },
];

test('系统来源归因：只认平台透传参数，参数即真值', () => {
  const r = attributeBySystemSource({ installs });
  const byId = new Map(r.assignments.map((a) => [a.installId, a]));
  assert.equal(byId.get('i1').matched, true);
  assert.equal(byId.get('i1').channel, 'ch-a');
  assert.equal(byId.get('i3').matched, false);
  assert.match(byId.get('i3').reason, /no_system_source/);
});

test('指标口径：覆盖率=已归因/总安装；准确率=正确/已归因；campaign 分母不含自然量', () => {
  const sys = attributeBySystemSource({ installs });
  const mCamp = evaluateAttribution(sys.assignments, installs, { population: 'campaign' });
  assert.equal(mCamp.total, 3);
  assert.equal(mCamp.attributed, 2);
  assert.equal(mCamp.correct, 2);
  assert.ok(Math.abs(mCamp.coverage - 2 / 3) < 1e-12);
  assert.equal(mCamp.accuracy, 1);
  assert.ok(Math.abs(mCamp.matchRate - 2 / 3) < 1e-12); // 题面式子
  const mAll = evaluateAttribution(sys.assignments, installs, { population: 'all' });
  assert.equal(mAll.total, 4);
  assert.equal(mAll.coverage, 0.5);
});

test('指纹错配计入 wrong 并进入 wrongCases', () => {
  const assignments = [
    { installId: 'i1', matched: true, channel: 'ch-b', clickId: 'c9' }, // 真值 ch-a → 错
    { installId: 'i2', matched: true, channel: 'ch-b' },
    { installId: 'i3', matched: false, channel: null },
  ];
  const m = evaluateAttribution(assignments, installs, { population: 'campaign' });
  assert.equal(m.correct, 1);
  assert.equal(m.wrong, 1);
  assert.ok(Math.abs(m.accuracy - 0.5) < 1e-12);
  assert.equal(m.wrongCases[0].installId, 'i1');
});

test('自然量被记成付费渠道在 all 口径下算错误', () => {
  const assignments = [
    { installId: 'i1', matched: true, channel: 'ch-a' },
    { installId: 'i2', matched: true, channel: 'ch-b' },
    { installId: 'i3', matched: false },
    { installId: 'i4', matched: true, channel: 'ch-a' }, // 自然量被错记
  ];
  const m = evaluateAttribution(assignments, installs, { population: 'all' });
  assert.equal(m.wrong, 1);
  assert.equal(m.accuracy, 2 / 3);
});

test('排序选型：覆盖率高但精度略低的指纹在双指标合成下胜出且过精度闸门', () => {
  const sysMetrics = { total: 800, attributed: 321, correct: 321, wrong: 0, coverage: 0.401, accuracy: 1, correctRate: 0.401 };
  const fpMetrics = { total: 800, attributed: 667, correct: 651, wrong: 16, coverage: 0.834, accuracy: 0.976, correctRate: 0.814 };
  const c = compareMethods([
    { method: 'system_source', metrics: sysMetrics },
    { method: 'fingerprint', metrics: fpMetrics },
  ]);
  assert.equal(c.winner, 'fingerprint');
  assert.deepEqual(c.ranked.map((r) => r.method), ['fingerprint', 'system_source']);
  assert.ok(c.paretoFrontier.includes('fingerprint') && c.paretoFrontier.includes('system_source'));
  assert.equal(c.ranked[0].precisionEligible, true);
});

test('精度闸门：准确率低于 0.95 的方法不能凭覆盖率入选', () => {
  const bad = { total: 100, attributed: 99, correct: 80, wrong: 19, coverage: 0.99, accuracy: 80 / 99, correctRate: 0.8 };
  const good = { total: 100, attributed: 40, correct: 40, wrong: 0, coverage: 0.4, accuracy: 1, correctRate: 0.4 };
  const c = compareMethods([{ method: 'weak_fp', metrics: bad }, { method: 'sys', metrics: good }], { precisionFloor: 0.95 });
  assert.equal(c.winner, 'sys');
  assert.equal(c.ranked[0].method, 'weak_fp'); // 总分仍可能高，但闸门决定选型
});

test('权重敏感性：合理权重区间内选型不变', () => {
  const sysMetrics = { total: 800, attributed: 321, correct: 321, wrong: 0, coverage: 0.401, accuracy: 1, correctRate: 0.401 };
  const fpMetrics = { total: 800, attributed: 667, correct: 651, wrong: 16, coverage: 0.834, accuracy: 0.976, correctRate: 0.814 };
  const pairs = [[0.5, 0.5], [0.7, 0.3], [0.3, 0.7], [0.6, 0.4], [0.4, 0.6]];
  const s = weightSensitivity([
    { method: 'system_source', metrics: sysMetrics },
    { method: 'fingerprint', metrics: fpMetrics },
  ], pairs);
  assert.ok(s.every((r) => r.winner === 'fingerprint'));
});

test('空归因也能安全评估', () => {
  const m = evaluateAttribution([], installs);
  assert.equal(m.attributed, 0);
  assert.equal(m.accuracy, 0);
  assert.equal(m.coverage, 0);
});
