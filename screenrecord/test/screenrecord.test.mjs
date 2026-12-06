
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunk, checkLimit, downgrade, shouldMask } from '../src/screenrecord.mjs';

test('按段切分', () => {
  assert.equal(chunk(150000, { maxChunkMs: 60000 }).length, 3);
});
test('最后一段缩短', () => {
  const c = chunk(150000, { maxChunkMs: 60000 });
  assert.equal(c[2].end, 150000);
});
test('零时长无段', () => {
  assert.deepEqual(chunk(0), []);
});
test('未到上限', () => {
  assert.equal(checkLimit(1000).level, 'ok');
});
test('接近上限预警', () => {
  // 上限默认 600000，取 95% 附近才是预警
  assert.equal(checkLimit(570000).level, 'warn');
});
test('达到上限要停', () => {
  assert.equal(checkLimit(700000).level, 'stop');
});
test('预警给剩余时间', () => {
  assert.ok(checkLimit(570000).leftMs > 0);
});
test('降质换档', () => {
  const r = downgrade({ width: 1080, height: 1920, bitrate: 8000000 });
  assert.equal(r.width, 720);
});
test('降质同时降码率', () => {
  const r = downgrade({ width: 1080, height: 1920, bitrate: 8000000 });
  assert.ok(r.bitrate < 8000000);
});
test('已是最低档不再降', () => {
  const r = downgrade({ width: 480, height: 854, bitrate: 1500000 });
  assert.equal(r.downgraded, false);
});
test('与敏感区重叠要遮', () => {
  assert.equal(shouldMask({ x: 0, y: 0, width: 100, height: 100 }, { sensitive: [{ x: 50, y: 50, width: 100, height: 100 }] }), true);
});
test('不重叠不遮', () => {
  assert.equal(shouldMask({ x: 0, y: 0, width: 10, height: 10 }, { sensitive: [{ x: 500, y: 500, width: 100, height: 100 }] }), false);
});

import {
  createRecorder, captureScope, shouldNotify, markNotified,
  storagePath, exportTo, planCleanup, retentionTradeoff,
} from '../src/screenrecord.mjs';

test('前台可以开始', () => {
  const r = createRecorder();
  assert.equal(r.start().ok, true);
});
test('切后台显式停采集', () => {
  const r = createRecorder();
  r.start();
  const e = r.onAppState('background');
  assert.equal(e.reason, 'background');
  assert.equal(r.state.capturing, false);
});
test('停掉后不变量满足：后台不采集', () => {
  const r = createRecorder();
  r.start();
  r.onAppState('background');
  assert.equal(r.state.capturing && !r.state.foreground, false);
});
test('后台不能开始', () => {
  const r = createRecorder();
  r.onAppState('background');
  assert.equal(r.start().reason, 'not_foreground');
});
test('回前台不自动恢复', () => {
  const r = createRecorder();
  r.start();
  r.onAppState('background');
  r.onAppState('foreground');
  assert.equal(r.state.capturing, false);
});
test('杀进程也停', () => {
  const r = createRecorder();
  r.start();
  const e = r.onTerminate();
  assert.equal(e.reason, 'terminate');
  assert.equal(r.state.capturing, false);
});
test('重复开始被拒', () => {
  const r = createRecorder();
  r.start();
  assert.equal(r.start().reason, 'already_recording');
});
test('重复停止被拒', () => {
  const r = createRecorder();
  assert.equal(r.stop().reason, 'not_recording');
});
test('新系统只录应用画面', () => {
  assert.equal(captureScope({ sdk: 34 }).scope, 'app');
});
test('边界：33 仍退回全屏', () => {
  assert.equal(captureScope({ sdk: 33 }).fallback, true);
});
test('老系统退回全屏并告知', () => {
  const s = captureScope({ sdk: 28 });
  assert.equal(s.scope, 'screen');
  assert.equal(s.fallback, true);
  assert.equal(s.notice, true);
  assert.ok(s.message.includes('整个屏幕'));
});
test('新系统无需告知', () => {
  assert.equal(captureScope({ sdk: 34 }).notice, false);
});
test('退回说明只弹一次', () => {
  const s = captureScope({ sdk: 28 });
  assert.equal(shouldNotify({}, s), true);
  assert.equal(shouldNotify(markNotified({}, s), s), false);
});
test('升级到支持后不再弹', () => {
  const old = captureScope({ sdk: 28 });
  const state = markNotified({}, old);
  assert.equal(shouldNotify(state, captureScope({ sdk: 34 })), false);
  const back = captureScope({ sdk: 28 });
  assert.equal(shouldNotify(state, back), false);
});
test('录像默认存私有目录', () => {
  const r = storagePath('a.mp4');
  assert.equal(r.private, true);
  assert.equal(r.survivesUninstall, false);
});
test('显式给公共目录才写公共目录', () => {
  const r = storagePath('a.mp4', { publicDir: '/sdcard/DCIM' });
  assert.equal(r.survivesUninstall, true);
});
test('导出复制不删源', () => {
  const e = exportTo({ name: 'a.mp4', path: 'files/recordings/a.mp4' }, { publicDir: '/sdcard/DCIM' });
  assert.equal(e.ok, true);
  assert.equal(e.removeSource, false);
});
test('无公共目录导出失败', () => {
  const e = exportTo({ name: 'a.mp4', path: 'x' }, {});
  assert.equal(e.ok, false);
  assert.equal(e.reason, 'no_public_dir');
  assert.equal(e.to, null);
});
test('过期文件被清理', () => {
  const files = [
    { name: 'old', createdAt: 0, size: 10 },
    { name: 'new', createdAt: 500, size: 10 },
  ];
  const p = planCleanup(files, { now: 550, retainMs: 100 });
  assert.deepEqual(p.remove.map((r) => r.name), ['old']);
});
test('无过期文件都保留', () => {
  const p = planCleanup([{ name: 'a', createdAt: 900, size: 1 }], { now: 1000, retainMs: 7 * 86400000 });
  assert.equal(p.kept.length, 1);
});
test('超大小上限删最旧的', () => {
  const files = [
    { name: 'a', createdAt: 0, size: 100 },
    { name: 'b', createdAt: 1, size: 100 },
  ];
  const p = planCleanup(files, { now: 10, retainMs: Infinity, maxBytes: 100 });
  assert.equal(p.remove[0].name, 'a');
  assert.equal(p.remove[0].reason, 'over_size');
  assert.equal(p.keptBytes, 100);
});
test('保留时长 0 从严', () => {
  const t = retentionTradeoff(0);
  assert.equal(t.level, 'strict');
  assert.equal(t.keepsHistory, false);
});
