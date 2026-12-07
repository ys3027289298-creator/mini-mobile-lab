
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  write, sensitive, push, read,
  classifyText, prune, record, syncable, canRead, approachComparison,
} from '../src/clipboard.mjs';

test('写入多格式', () => {
  assert.equal(write({ 'text/plain': 'a', 'text/html': '<b>a</b>' }).formats.length, 2);
});
test('空内容被拒', () => {
  assert.equal(write({}).reason, 'empty');
});
test('密码框拦截', () => {
  assert.equal(sensitive({ secureField: true }).reason, 'secure_field');
});
test('普通输入框放行', () => {
  assert.equal(sensitive({}).block, false);
});
test('连续相同内容合并', () => {
  assert.equal(push([{ text: 'a' }], { text: 'a' }).merged, true);
});
test('不同内容新增', () => {
  assert.equal(push([{ text: 'a' }], { text: 'b' }).history.length, 2);
});
test('超过上限截断', () => {
  const h = Array.from({ length: 3 }, (_, i) => ({ text: String(i) }));
  assert.equal(push(h, { text: 'x' }, { limit: 3 }).history.length, 3);
});
test('按目标格式读取', () => {
  const e = { formats: { 'text/html': '<b>a</b>', 'text/plain': 'a' } };
  assert.equal(read(e, ['text/plain']).value, 'a');
});
test('不支持时返回空', () => {
  assert.equal(read({ formats: {} }, ['image/png']).format, null);
});

// 自绘输入框：没有 secureField 标记，靠内容特征判定兜住
test('自绘控件里的强口令被内容判定拦住', () => {
  const v = sensitive({ text: 'Xk9#mQ2$vL' });
  assert.equal(v.block, true);
  assert.equal(v.reason, 'content_heuristic');
});
test('命中口令词表的短文本被判敏感', () => {
  assert.equal(sensitive({ text: 'password=123456' }).reason, 'password_word');
});
test('正常中文长文本不被误判', () => {
  const text = '这是一段正常的中文长文本，讲的是周末去公园散步的事情，没有任何特殊内容。';
  assert.equal(classifyText(text).sensitive, false);
});
test('普通英文句子不被误判', () => {
  assert.equal(classifyText('the quick brown fox jumps over the lazy dog').sensitive, false);
});

// 统一写入入口：源头标记和粘贴回写都在这一道被拦
test('写入入口拦截敏感文本', () => {
  const r = write({ 'text/plain': 'Abcdef1!xyz' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'sensitive_blocked');
});
test('粘贴回写同一敏感内容仍被入口拦住', () => {
  const payload = { 'text/plain': 'Tr0ub4dor&3x' };
  assert.equal(write(payload).ok, false);
  // 模拟别处粘贴后应用再次写回剪贴板：没有任何来源标记，入口仍要拦
  assert.equal(write(payload, {}).ok, false);
});
test('安全标记在写入入口同样生效', () => {
  assert.equal(write({ 'text/plain': 'whatever' }, { secureField: true }).reason, 'sensitive_blocked');
});

// 历史过期
test('超过 ttl 的记录被清掉', () => {
  const history = [
    { text: 'new', at: 2000 },
    { text: 'old', at: 0 },
  ];
  const r = prune(history, { now: 3000, ttlMs: 2000 });
  assert.equal(r.removed, 1);
  assert.deepEqual(r.history.map((e) => e.text), ['new']);
});
test('不设 ttl 时不过期', () => {
  const history = [{ text: 'old', at: 0 }];
  assert.equal(prune(history, { now: 99999 }).removed, 0);
});
test('入历史前统一过滤敏感内容', () => {
  const r = record([], { text: 'Abcdef1!xyz', at: 1000 });
  assert.equal(r.blocked, true);
  assert.equal(r.history.length, 0);
});
test('入历史时先清过期再写入', () => {
  const history = [{ text: 'old', at: 0 }];
  const r = record(history, { text: 'normal note', at: 5000 }, { now: 5000, ttlMs: 2000, limit: 50 });
  assert.equal(r.removed, 1);
  assert.equal(r.history[0].text, 'normal note');
});

// 同步排除与本地共用同一份判定
test('敏感内容不允许跨设备同步', () => {
  assert.equal(syncable({ text: 'Abcdef1!xyz' }).sync, false);
});
test('普通内容允许同步', () => {
  assert.equal(syncable({ text: 'meeting notes at noon' }).sync, true);
});

// 读取授权：前台或显式授权可读，后台应用读不到
test('前台应用可以读', () => {
  assert.equal(canRead({ id: 'app.a' }, { foregroundApp: 'app.a' }).allow, true);
});
test('用户显式授权过的应用可以后台读', () => {
  const r = canRead({ id: 'app.reader' }, { foregroundApp: 'app.front', granted: ['app.reader'] });
  assert.equal(r.allow, true);
  assert.equal(r.reason, 'explicit_grant');
});
test('未授权的后台应用读不到', () => {
  const r = canRead({ id: 'app.snoop' }, { foregroundApp: 'app.front', granted: [] });
  assert.equal(r.allow, false);
  assert.equal(r.reason, 'background_not_authorized');
});

// 路线对照：按覆盖率与成本二选一
test('两条路线的覆盖率与成本可对照', () => {
  const rows = approachComparison();
  const entry = rows.find((r) => r.approach === 'unified_entry_filter');
  const source = rows.find((r) => r.approach === 'source_intercept');
  assert.equal(entry.coverage, 'full');
  assert.equal(entry.coversCustomView, true);
  assert.equal(entry.coversPasteBack, true);
  assert.equal(source.coverage, 'partial');
  assert.equal(source.coversCustomView, false);
});
