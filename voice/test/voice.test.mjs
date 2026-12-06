
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  vad, usable, sortSegments, join, shouldStopPlayback,
  WORD_PRECISION_MS, quantizeMs, buildTranscript, locate,
  createSessionStore, createPlaybackSession,
  DEFAULT_RETENTION_DAYS, createAccessLog, grantAccess,
} from '../src/voice.mjs';

// ---- 分段 ----
test('单段语音', () => {
  const levels = [...Array(30).fill(0.1), ...Array(40).fill(0)];
  const s = vad(levels);
  assert.equal(s.length, 1);
});
test('两段之间静音被切开', () => {
  const levels = [...Array(30).fill(0.1), ...Array(40).fill(0), ...Array(30).fill(0.1), ...Array(40).fill(0)];
  assert.equal(vad(levels).length, 2);
});
test('静音不够长不切', () => {
  const levels = [...Array(30).fill(0.1), ...Array(5).fill(0), ...Array(30).fill(0.1), ...Array(40).fill(0)];
  assert.equal(vad(levels).length, 1);
});
test('全程静音无片段', () => {
  assert.equal(vad(Array(100).fill(0)).length, 0);
});

// ---- 保留判据：按内容，不按时长 ----
test('太短的短句只要有置信度就保留', () => {
  const r = usable({ start: 0, end: 5, confidence: 0.9 });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'confidence');
});
test('够长可用', () => {
  assert.equal(usable({ start: 0, end: 50 }).ok, true);
});
test('短且没识别过是待识别，不是丢弃', () => {
  const r = usable({ start: 0, end: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'recognize');
});
test('短且置信度低才丢弃', () => {
  const r = usable({ start: 0, end: 5, confidence: 0.2 });
  assert.equal(r.ok, false);
  assert.equal(r.action, 'drop');
});
test('人工标记过就保留，不看时长与置信度', () => {
  const r = usable({ start: 0, end: 2, confidence: 0.1, flagged: true });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'flagged');
  // 标记也可以落在段上
  const s = usable({ start: 0, end: 2, flagged: true });
  assert.equal(s.ok, true);
});
test('阈值可调', () => {
  const seg = { start: 0, end: 4, confidence: 0.5 };
  assert.equal(usable(seg, { minConfidence: 0.6 }).ok, false);
  assert.equal(usable(seg, { minConfidence: 0.4 }).ok, true);
});
test('时长只是辅助：同长度不同置信度结果不同', () => {
  assert.equal(usable({ start: 0, end: 6, confidence: 0.9 }).ok, true);
  assert.equal(usable({ start: 0, end: 6, confidence: 0.1 }).ok, false);
});

// ---- 稳定拼接：起点相同按原始序号 ----
test('起点相同的两段按 seq 排，不调换', () => {
  const a = { start: 100, end: 120, seq: 0, text: '同意' };
  const b = { start: 100, end: 140, seq: 1, text: '的话' };
  // 故意倒着传，且两段 start 完全相同（静音中点重合）
  const sorted = sortSegments([b, a]);
  assert.deepEqual(sorted.map((s) => s.text), ['同意', '的话']);
});
test('起点相同、没有 seq 时按原数组顺序', () => {
  const sorted = sortSegments([
    { start: 50, end: 70, text: 'b' },
    { start: 50, end: 60, text: 'a' },
  ]);
  assert.deepEqual(sorted.map((s) => s.text), ['b', 'a']);
});
test('不同起点仍按起点', () => {
  const sorted = sortSegments([
    { start: 200, end: 230, text: '后' },
    { start: 10, end: 40, text: '前' },
  ]);
  assert.deepEqual(sorted.map((s) => s.text), ['前', '后']);
});
test('排序是确定的：同一输入重放两次结果一致', () => {
  const input = [
    { start: 10, end: 20, seq: 3, text: 'x' },
    { start: 10, end: 25, seq: 1, text: 'y' },
    { start: 10, end: 22, seq: 2, text: 'z' },
  ];
  const one = sortSegments(input).map((s) => s.seq).join(',');
  const two = sortSegments(input).map((s) => s.seq).join(',');
  assert.equal(one, two);
  assert.equal(one, '1,2,3');
});

// ---- 原有拼接 ----
test('有停顿加标点', () => {
  const r = join([{ start: 0, end: 10, text: 'a' }, { start: 100, end: 110, text: 'b' }]);
  assert.equal(r, 'a，b');
});
test('连续不加标点', () => {
  const r = join([{ start: 0, end: 10, text: 'a' }, { start: 12, end: 20, text: 'b' }]);
  assert.equal(r, 'ab');
});
test('单段原样', () => {
  assert.equal(join([{ start: 0, end: 10, text: 'a' }]), 'a');
});

// ---- 词级时间戳与存储 ----
test('时间量化到 10ms', () => {
  assert.equal(WORD_PRECISION_MS, 10);
  assert.equal(quantizeMs(1234), 1230);
  assert.equal(quantizeMs(1235), 1240);
});
test('转写记录带音频偏移', () => {
  const t = buildTranscript([{ start: 100, end: 140, seq: 0, text: '您好', words: [{ text: '您', startMs: 0 }, { text: '好', startMs: 40 }] }], { frameMs: 20 });
  const seg = t.segments[0];
  assert.equal(seg.audioOffsetMs.start, 2000);
  assert.equal(seg.audioOffsetMs.end, 2800);
  assert.equal(seg.words[0].startMs, 2000);
  assert.equal(seg.words[1].startMs, 2040);
});
test('词时间是绝对偏移且已量化', () => {
  const t = buildTranscript([{ start: 3, end: 9, seq: 0, text: 'x', words: [{ text: 'x', startMs: 7, endMs: 33 }] }], { frameMs: 20 });
  assert.equal(t.segments[0].words[0].startMs, 70);
  assert.equal(t.segments[0].words[0].endMs, 90);
});
test('拼接顺序进入存储：起点相同不调换', () => {
  const t = buildTranscript([
    { start: 100, end: 120, seq: 1, text: '后半句' },
    { start: 100, end: 140, seq: 0, text: '前半句' },
  ]);
  assert.equal(t.segments.map((s) => s.seq).join(','), '0,1');
  assert.equal(t.segments[0].text, '前半句');
});
test('反向查：文本定位到秒数', () => {
  const t = buildTranscript([{
    start: 100, end: 200, seq: 0, text: '我同意',
    words: [{ text: '我', startMs: 200, endMs: 400 }, { text: '同意', startMs: 400, endMs: 900 }],
  }], { frameMs: 20 });
  const r = locate(t, '同意');
  assert.equal(r.found, true);
  assert.equal(r.startSec, 2.4);
  assert.equal(r.endSec, 2.9);
});
test('反向查跨词', () => {
  const t = buildTranscript([{
    start: 0, end: 100, seq: 0, text: '我同意这个方案',
    words: [
      { text: '我', startMs: 0, endMs: 200 }, { text: '同意', startMs: 200, endMs: 700 },
      { text: '这个', startMs: 700, endMs: 1000 }, { text: '方案', startMs: 1000, endMs: 1500 },
    ],
  }]);
  const r = locate(t, '同意这个');
  assert.equal(r.found, true);
  assert.equal(r.startSec, 0.2);
  assert.equal(r.endSec, 1.0);
});
test('反向查忽略标点与空白', () => {
  const t = buildTranscript([{
    start: 0, end: 100, seq: 0, text: '好，可以',
    words: [{ text: '好', startMs: 0, endMs: 300 }, { text: '可以', startMs: 600, endMs: 900 }],
  }]);
  assert.equal(locate(t, '好可以').found, true);
});
test('反向查不到返回未命中', () => {
  const t = buildTranscript([{ start: 0, end: 10, seq: 0, text: 'a', words: [{ text: 'a', startMs: 0, endMs: 100 }] }]);
  assert.equal(locate(t, '不存在').found, false);
  assert.equal(locate(t, '').found, false);
});

// ---- 重听：位置存会话 ----
test('首次进入从头播', () => {
  const s = createPlaybackSession();
  assert.equal(s.load('c1').positionSec, 0);
  assert.equal(s.load('c1').resumed, false);
});
test('保存后换设备能接着听', () => {
  const store = createSessionStore();
  const desktopA = createPlaybackSession({ store, sessionKey: 'ticket-88' });
  desktopA.save('c1', 42.5);
  const desktopB = createPlaybackSession({ store, sessionKey: 'ticket-88' });
  const r = desktopB.load('c1');
  assert.equal(r.positionSec, 42.5);
  assert.equal(r.resumed, true);
});
test('位置属于会话不属于设备：不同会话互不串', () => {
  const store = createSessionStore();
  createPlaybackSession({ store, sessionKey: 'ticket-1' }).save('c1', 10);
  const other = createPlaybackSession({ store, sessionKey: 'ticket-2' });
  assert.equal(other.load('c1').positionSec, 0);
});
test('负位置不入库', () => {
  const s = createPlaybackSession();
  assert.equal(s.save('c1', -1).saved, false);
});
test('同一通话不同会话互不影响', () => {
  const s = createPlaybackSession();
  s.save('c1', 5); s.save('c2', 9);
  assert.equal(s.load('c1').positionSec, 5);
  assert.equal(s.load('c2').positionSec, 9);
});

// ---- 访问留痕 ----
test('默认保留 180 天', () => {
  assert.equal(DEFAULT_RETENTION_DAYS, 180);
  assert.equal(createAccessLog().retentionDays, 180);
});
test('无操作人不留痕也不发地址', () => {
  const log = createAccessLog();
  const r = grantAccess(log, { callId: 'c1', fromSec: 1 });
  assert.equal(r.granted, false);
  assert.equal(log.size, 0);
});
test('发签名地址必留痕，记人和区间', () => {
  const log = createAccessLog();
  const r = grantAccess(log, { actor: 'agent-7', callId: 'c1', fromSec: 2, toSec: 5 });
  assert.equal(r.granted, true);
  assert.equal(log.size, 1);
  const e = log.list({ callId: 'c1' })[0];
  assert.equal(e.actor, 'agent-7');
  assert.equal(e.fromSec, 2);
  assert.equal(e.toSec, 5);
});
test('审计给出谁听过哪一段', () => {
  const log = createAccessLog();
  log.record({ actor: 'a1', callId: 'c1', fromSec: 0, toSec: 3 });
  log.record({ actor: 'a2', callId: 'c1', fromSec: 10, toSec: 12 });
  const a = log.audit('c1');
  assert.equal(a.count, 2);
  assert.deepEqual(a.actors.sort(), ['a1', 'a2']);
  assert.deepEqual(a.events.map((e) => e.fromSec), [0, 10]);
});
test('超出保留期的旧记录被清掉', () => {
  let t = 0;
  const log = createAccessLog({ retentionDays: 1, now: () => t });
  log.record({ actor: 'a', callId: 'c1' });
  t = 2 * 24 * 60 * 60 * 1000;
  log.record({ actor: 'b', callId: 'c2' });
  assert.equal(log.size, 1);
  assert.equal(log.list({ callId: 'c1' }).length, 0);
});
test('保留期必须为正', () => {
  assert.throws(() => createAccessLog({ retentionDays: 0 }), /retentionDays/);
});
test('非法区间不记录', () => {
  const log = createAccessLog();
  assert.equal(log.record({ actor: 'a', callId: 'c1', fromSec: -1 }).logged, false);
  assert.equal(log.size, 0);
});
test('同毫秒的连续访问顺序稳定', () => {
  let t = 0;
  const log = createAccessLog({ now: () => t });
  log.record({ actor: 'a', callId: 'c1' });
  log.record({ actor: 'b', callId: 'c1' });
  assert.deepEqual(log.list({ callId: 'c1' }).map((e) => e.at), [0, 1]);
});

// ---- 原有打断行为 ----
test('说话时停播放', () => {
  assert.equal(shouldStopPlayback(true), true);
});
test('不说话不停', () => {
  assert.equal(shouldStopPlayback(false), false);
});
