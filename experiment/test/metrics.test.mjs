
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rate,
  gapPp,
  relativeChange,
  relativeChangePercent,
  erf,
  normalCdf,
  normalQuantile,
  normalCriticalValue,
  normalTwoSidedP,
  compareRetention,
  verdict,
} from '../src/metrics.mjs';

test('rate 基本计算与除零保护', () => {
  assert.equal(rate(4980, 13000), 4980 / 13000);
  assert.throws(() => rate(1, 0), /正数/);
});

test('百分点差与相对降幅的口径', () => {
  assert.equal(gapPp(0.3710769, 0.3830769), (0.3710769 - 0.3830769) * 100);
  // 窄屏 canonical：A=30.0%，B=26.1% -> 绝对 -3.9pp，相对 -13%
  assert.ok(Math.abs(gapPp(0.261, 0.3) - -3.9) < 1e-12);
  assert.ok(Math.abs(relativeChangePercent(0.261, 0.3) - -13) < 1e-12);
  assert.equal(relativeChangePercent(0.42, 0.42), 0); // 宽屏持平
  assert.throws(() => relativeChange(0.1, 0), /对照组留存必须为正/);
});

test('erf / 正态分位数数值正确', () => {
  assert.ok(Math.abs(normalCriticalValue(0.95) - 1.959964) < 1e-5);
  assert.ok(Math.abs(normalCriticalValue(0.99) - 2.575829) < 1e-5);
  assert.ok(Math.abs(normalQuantile(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-12);
  assert.ok(Math.abs(normalTwoSidedP(1.959964) - 0.05) < 1e-4);
  assert.ok(Math.abs(erf(0) - 0) < 1e-12);
});

test('设备口径 canonical 报表：-1.2pp，z≈-2，95% 区间勉强不含 0（旧结论的来源）', () => {
  const c = compareRetention({ retained: 4980, users: 13000 }, { retained: 4824, users: 13000 });
  assert.ok(Math.abs(c.gapPp - -1.2) < 1e-9);
  assert.ok(Math.abs(c.z - -1.9962) < 1e-3);
  assert.ok(c.pValue < 0.05);
  assert.equal(c.significant, true);
  assert.equal(c.crossesZero, false);
  assert.ok(c.ciLowPp < 0 && c.ciHighPp < 0); // [-2.38, -0.02]
  const v = verdict(c);
  assert.equal(v.label, 'significant');
});

test('账号口径重算：-0.3pp，区间跨 0，判为噪声', () => {
  const c = compareRetention({ retained: 4000, users: 10000 }, { retained: 3970, users: 10000 });
  assert.ok(Math.abs(c.gapPp - -0.3) < 1e-9);
  assert.ok(Math.abs(c.z - -0.4333) < 1e-3);
  assert.ok(c.pValue > 0.5);
  assert.equal(c.significant, false);
  assert.equal(c.crossesZero, true);
  assert.ok(c.ciLowPp < 0 && c.ciHighPp > 0);
  assert.equal(verdict(c).label, 'noise');
});

test('样本越大区间越窄：同样 -0.3pp，大样本可能显著', () => {
  const small = compareRetention({ retained: 30, users: 100 }, { retained: 29, users: 100 });
  const big = compareRetention({ retained: 3000, users: 10000 }, { retained: 2900, users: 10000 });
  assert.ok(big.sePp < small.sePp);
});

test('置信度越高临界值越大、区间越宽', () => {
  const c90 = compareRetention({ retained: 4000, users: 10000 }, { retained: 3970, users: 10000 }, { confidence: 0.9 });
  const c99 = compareRetention({ retained: 4000, users: 10000 }, { retained: 3970, users: 10000 }, { confidence: 0.99 });
  assert.ok(c99.ciHighPp - c99.ciLowPp > c90.ciHighPp - c90.ciLowPp);
});
