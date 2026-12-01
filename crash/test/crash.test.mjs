
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeStack, fingerprint, aggregate, isANR, minDetectable,
  classifyFrame, symbolicationCoverage, attributeRootCause, deviceCluster,
  MAX_UNSYMBOLICATED_RATIO, CLUSTER_RATIO_THRESHOLD, DEFAULT_MIN_DEVICE_SAMPLES,
} from '../src/crash.mjs';

test('行号被去掉', () => {
  const n = normalizeStack('at foo (a.js:10:5)');
  assert.ok(!n.includes('10:5'));
});
test('十六进制地址被归一', () => {
  assert.equal(normalizeStack('at x@deadbeef'), 'at x@x');
});
test('空白行被过滤', () => {
  assert.equal(normalizeStack('a\n\n  \nb'), 'a\nb');
});
test('指纹稳定', () => {
  assert.equal(fingerprint('a\nb'), fingerprint('a\nb'));
});
test('行号不同指纹相同', () => {
  assert.equal(fingerprint('at f (x.js:1:2)'), fingerprint('at f (x.js:9:9)'));
});
test('不同堆栈指纹不同', () => {
  assert.notEqual(fingerprint('at a'), fingerprint('at b'));
});
test('同指纹聚合计数', () => {
  const r = aggregate([
    { stack: 'at f (x:1:2)', at: 10, device: 'a' },
    { stack: 'at f (x:3:4)', at: 20, device: 'b' },
  ]);
  assert.equal(r.length, 1);
  assert.equal(r[0].count, 2);
  assert.equal(r[0].devices, 2);
});
test('不同指纹分开统计', () => {
  const r = aggregate([{ stack: 'a', at: 1 }, { stack: 'b', at: 2 }]);
  assert.equal(r.length, 2);
});
test('按次数降序', () => {
  const r = aggregate([
    { stack: 'a', at: 1 },
    { stack: 'b', at: 1 }, { stack: 'b', at: 2 },
  ]);
  assert.equal(r[0].count, 2);
});
test('时间范围取最值', () => {
  const r = aggregate([{ stack: 'a', at: 5 }, { stack: 'a', at: 1 }]);
  assert.equal(r[0].first, 1);
  assert.equal(r[0].last, 5);
});
test('ANR 阈值', () => {
  assert.equal(isANR(4999), false);
  assert.equal(isANR(5000), true);
});
test('最小可测时长', () => {
  assert.equal(minDetectable(100), 200);
  assert.equal(minDetectable(0), -1);
});

const OPTS = {
  appModules: ['com.example.app'],
  sdkModules: ['com.thirdparty.sdk'],
};
const frame = (module, symbolicated = true) => ({ module, symbolicated });

test('帧归类：app/sdk/system/未符号化', () => {
  assert.equal(classifyFrame(frame('com.example.app.foo'), OPTS), 'app');
  assert.equal(classifyFrame(frame('com.thirdparty.sdk.bar'), OPTS), 'sdk');
  assert.equal(classifyFrame(frame('libandroid_runtime.so'), OPTS), 'system');
  assert.equal(classifyFrame({ symbolicated: false }, OPTS), 'unknown');
});

test('栈顶是系统库但栈里有 app 帧时，崩溃点不算根因，取第一个 app 帧', () => {
  const frames = [
    frame('libandroid_runtime.so'),              // 栈顶：系统库空指针，表现在这里
    frame('com.thirdparty.sdk.NativeBridge'),    // 调用方：SDK 传入的参数
    frame('com.example.app.Page'),
  ];
  const r = attributeRootCause(frames, OPTS);
  assert.equal(r.tier, 'app');
  assert.equal(r.rootCause.module, 'com.example.app.Page');
});

test('整条栈没有 app 帧时取第一个 SDK 帧', () => {
  const frames = [
    frame('libc.so'),
    frame('com.thirdparty.sdk.NativeBridge'),
    frame('com.thirdparty.sdk.Other'),
  ];
  const r = attributeRootCause(frames, OPTS);
  assert.equal(r.tier, 'sdk');
  assert.equal(r.reason, 'first-sdk-frame');
  assert.equal(r.rootCause.module, 'com.thirdparty.sdk.NativeBridge');
});

test('整条栈没有 app 也没有 SDK 帧才归系统问题', () => {
  const frames = [frame('libc.so'), frame('libandroid_runtime.so')];
  const r = attributeRootCause(frames, OPTS);
  assert.equal(r.tier, 'system');
  assert.equal(r.reason, 'no-nonsystem-frame');
  assert.equal(r.rootCause.module, 'libc.so');
});

test('未符号化帧按系统帧跳过，不影响第一个非系统帧', () => {
  const frames = [
    { symbolicated: false },
    frame('com.thirdparty.sdk.NativeBridge'),
  ];
  const r = attributeRootCause(frames, OPTS);
  assert.equal(r.tier, 'sdk');
});

test('覆盖率：未符号化占比不超过一成时可信', () => {
  const ok = symbolicationCoverage([
    { symbolicated: false }, frame('libc.so'), frame('libc.so'),
    frame('libc.so'), frame('libc.so'), frame('libc.so'),
    frame('libc.so'), frame('libc.so'), frame('libc.so'), frame('libc.so'),
  ]);
  assert.equal(ok.unsymbolicatedRatio, 0.1);
  assert.equal(ok.trusted, true);
});

test('覆盖率：未符号化占比超过一成时归因不可信', () => {
  const frames = [
    { symbolicated: false }, { symbolicated: false },
    frame('libc.so'), frame('com.thirdparty.sdk.NativeBridge'),
    frame('libc.so'), frame('libc.so'), frame('libc.so'),
    frame('libc.so'), frame('libc.so'), frame('libc.so'),
  ];
  const cov = symbolicationCoverage(frames);
  assert.equal(cov.unsymbolicatedRatio, 0.2);
  assert.equal(cov.trusted, false);
  const r = attributeRootCause(frames, OPTS);
  assert.equal(r.trusted, false);
  assert.equal(r.tier, 'sdk'); // 结果仍给出，但标记不可信
});

test('空栈不归到任何模块', () => {
  const r = attributeRootCause([], OPTS);
  assert.equal(r.tier, 'unknown');
  assert.equal(r.trusted, false);
  assert.equal(r.rootCause, null);
});

test('同一份崩溃日志分析两次根因完全一致', () => {
  const frames = [
    frame('libc.so'),
    frame('com.thirdparty.sdk.NativeBridge'),
    frame('com.example.app.Page'),
    { symbolicated: false },
  ];
  const a = attributeRootCause(frames, OPTS);
  const b = attributeRootCause(JSON.parse(JSON.stringify(frames)), OPTS);
  assert.deepEqual(a, b);
  for (let i = 0; i < 10; i++) assert.deepEqual(attributeRootCause(frames, OPTS), a);
});

test('机型聚集：比值超过 3 才聚集', () => {
  // 机型错误率 0.10，整体错误率 0.025 → 比值 4
  const r = deviceCluster({ deviceErrors: 10, deviceSamples: 100, totalErrors: 25, totalSamples: 1000 });
  assert.equal(r.reliable, true);
  assert.equal(r.clustered, true);
  assert.equal(r.ratio, 4);
});

test('机型聚集：比值等于 3 不算聚集（样本量足够）', () => {
  const r = deviceCluster({ deviceErrors: 30, deviceSamples: 300, totalErrors: 100, totalSamples: 3000 });
  assert.equal(r.ratio, 3);
  assert.equal(r.clustered, false);
});

test('机型聚集：比值低于 3 视为样本波动，不聚集', () => {
  const r = deviceCluster({ deviceErrors: 5, deviceSamples: 100, totalErrors: 25, totalSamples: 1000 });
  assert.equal(r.clustered, false);
});

test('机型样本量不足时先拦截，比值不可靠', () => {
  const r = deviceCluster(
    { deviceErrors: 5, deviceSamples: 20, totalErrors: 25, totalSamples: 1000 },
    { minDeviceSamples: DEFAULT_MIN_DEVICE_SAMPLES },
  );
  assert.equal(r.reliable, false);
  assert.equal(r.clustered, false);
  assert.equal(r.reason, 'sample-too-small');
  assert.equal(r.ratio, null);
});

test('阈值取规格精确值（在 ±20% 接受带内）', () => {
  assert.equal(MAX_UNSYMBOLICATED_RATIO, 0.1);
  assert.equal(CLUSTER_RATIO_THRESHOLD, 3);
  assert.ok(MAX_UNSYMBOLICATED_RATIO >= 0.1 * 0.8 && MAX_UNSYMBOLICATED_RATIO <= 0.1 * 1.2);
  assert.ok(CLUSTER_RATIO_THRESHOLD >= 3 * 0.8 && CLUSTER_RATIO_THRESHOLD <= 3 * 1.2);
});
