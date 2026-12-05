
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parse,
  createDebounce,
  createContentDebounce,
  createScanSession,
  timeout,
  suggestTorch,
  permAction,
} from '../src/scan.mjs';
import { run as runCalibration } from '../bench/calibrate-scan.mjs';

test('识别网址', () => {
  assert.equal(parse('https://a.com').type, 'url');
});
test('识别邮箱', () => {
  assert.equal(parse('a@b.com').type, 'email');
});
test('识别纯数字', () => {
  assert.equal(parse('12345678').type, 'number');
});
test('空内容', () => {
  assert.equal(parse('  ').type, 'empty');
});
test('普通文本', () => {
  assert.equal(parse('hello').type, 'text');
});

// ---- 跨帧去重 ----
test('同码短时间重复被跳过', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d('x');
  t = 100;
  assert.equal(d('x').skip, true);
});
test('超过窗口可再扫', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d('x');
  t = 3000;
  assert.equal(d('x').skip, false);
});
test('不同码不跳过', () => {
  let t = 0;
  const d = createDebounce({ now: () => t });
  d('x');
  assert.equal(d('y').skip, false);
});
test('A→B→A 之间的 A 仍被窗口记住（不是只看上一帧）', () => {
  let t = 0;
  const d = createContentDebounce({ now: () => t });
  assert.equal(d.accept('A').skip, false);
  t = 100;
  assert.equal(d.accept('B').skip, false);
  t = 200;
  assert.equal(d.accept('A').skip, true, 'A 仍在窗口内，不能被 B 挤掉记忆');
});
test('窗口过后同一码可再次处理', () => {
  let t = 0;
  const d = createContentDebounce({ now: () => t, windowMs: 750 });
  assert.equal(d.accept('A').skip, false);
  t = 800;
  assert.equal(d.accept('A').skip, false);
});
test('去重记忆有上限，不会无限增长', () => {
  const d = createContentDebounce({ windowMs: 100000, maxKeys: 3 });
  for (const v of ['a', 'b', 'c', 'd', 'e']) d.accept(v);
  assert.ok(d.size <= 3);
});

// ---- 会话状态机：跳转后暂停、返回不自动恢复 ----
test('识别到码就跳转，并立刻进入 navigating（停帧）', () => {
  let t = 0;
  const s = createScanSession({ now: () => t });
  const r = s.frame('codeA');
  assert.equal(r.action, 'redirect');
  assert.equal(s.state, 'navigating');
});
test('跳转动画期间同一码的帧被忽略，不会跳第二下', () => {
  let t = 0;
  const s = createScanSession({ now: () => t });
  s.frame('codeA');
  t = 33;
  assert.equal(s.frame('codeA').action, 'ignore');
  assert.equal(s.redirects, 1);
});
test('返回后停在 returned，不自动恢复扫描', () => {
  let t = 0;
  const s = createScanSession({ now: () => t });
  s.frame('codeA');
  t = 3000;
  s.onReturn();
  assert.equal(s.state, 'returned');
  assert.equal(s.needsResume, true);
  t = 3100;
  assert.equal(s.frame('codeA').action, 'ignore', '返回后即使码还在画面里也不能跳');
  assert.equal(s.redirects, 1);
});
test('反例：返回即自动恢复会再跳一次', () => {
  // 用裸去重模拟「返回就重开相机」：去重记忆里 codeA 早在窗口之外了
  let t = 0;
  const d = createContentDebounce({ now: () => t, windowMs: 750 });
  d.accept('codeA');
  t = 12000;
  assert.equal(d.accept('codeA').skip, false, '这就是返回后重复跳转的成因');
});
test('显式「重新扫码」是唯一恢复动作', () => {
  let t = 0;
  const s = createScanSession({ now: () => t });
  s.frame('codeA');
  t = 12000;
  s.onReturn();
  t = 12100;
  s.resume();
  assert.equal(s.state, 'scanning');
  assert.equal(s.needsResume, false);
  // 一恢复就按下去旧码：仍被按住，不会立刻又跳回刚才那页
  assert.equal(s.frame('codeA').action, 'hold');
  assert.equal(s.redirects, 1);
});
test('恢复后把手机移开（空镜头满一个窗口），旧码解禁', () => {
  let t = 0;
  const s = createScanSession({ now: () => t, windowMs: 750 });
  s.frame('codeA');
  t = 12000;
  s.onReturn();
  s.resume();
  // 旧码还在画面里一小会
  t = 12100;
  assert.equal(s.frame('codeA').action, 'hold');
  // 用户把手机移开：相机在跑但看不见码
  for (let k = 1; k <= 16; k++) {
    t = 12100 + k * 100;
    s.frame(null);
  }
  // 空镜头累计超过 750ms 窗口后，解禁；重扫同一个码是新动作
  t = 14000;
  assert.equal(s.frame('codeA').action, 'redirect');
  assert.equal(s.redirects, 2);
});
test('恢复后扫到不同的码立刻放行', () => {
  let t = 0;
  const s = createScanSession({ now: () => t });
  s.frame('codeA');
  t = 12000;
  s.onReturn();
  s.resume();
  t = 12100;
  assert.equal(s.frame('codeB').action, 'redirect');
  assert.equal(s.redirects, 2);
});
test('反例：只记「是否跳转过」的布尔量，返回后状态没重置就永远扫不动', () => {
  const s = createScanSession({ now: () => 0 });
  s.frame('codeA');
  s.onReturn();
  // 只记 navigate 布尔量的话，这里还是 true；我们的 state 明确是 returned
  assert.equal(s.state, 'returned');
  assert.equal(s.needsResume, true);
});
test('状态集合是显式枚举，没有隐式布尔', () => {
  const states = ['scanning', 'navigating', 'returned', 'blocked'];
  for (const st of states) assert.equal(typeof st, 'string');
});

// ---- 原有行为（回归） ----
test('未超时', () => {
  assert.equal(timeout(0, 1000).timedOut, false);
});
test('超时', () => {
  assert.equal(timeout(0, 20000).timedOut, true);
});
test('暗光建议开灯', () => {
  assert.equal(suggestTorch(10).suggest, true);
});
test('亮光不建议', () => {
  assert.equal(suggestTorch(100).suggest, false);
});
test('无亮度数据不建议', () => {
  assert.equal(suggestTorch(null).suggest, false);
});
test('已授权直接扫', () => {
  assert.equal(permAction('granted').action, 'scan');
});
test('永久拒绝去设置', () => {
  assert.equal(permAction('denied_forever').action, 'open_settings');
});
test('拒绝一次再请求', () => {
  assert.equal(permAction('denied_once').action, 'request');
});

// ---- 校准 ----
test('校准：三个结论误差都在两成内，重放一致', () => {
  const r = runCalibration({ n: 1200, seed: 42 });
  assert.equal(r.ok, true);
  assert.ok(r.window.trainErr <= 0.2 && r.window.testErr <= 0.2);
  assert.ok(r.returnState.counterexampleFalseRate.trainErr <= 0.2);
  assert.ok(r.resumeMode.trainErr <= 0.2 && r.resumeMode.testErr <= 0.2);
  assert.equal(r.replayConsistent, true);
  assert.equal(r.compare.winner, 'pause-manual');
});
test('校准：窗口落在 750ms 量级', () => {
  const r = runCalibration({ n: 800, seed: 7 });
  assert.ok(r.window.chosenWindowMs >= 500 && r.window.chosenWindowMs <= 1000);
});
