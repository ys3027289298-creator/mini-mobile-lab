
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, degrade, receipt } from '../src/shareintent.mjs';

test('文本分享', () => {
  assert.equal(build('text', { text: 'hi' }).type, 'text');
});
test('图片分享', () => {
  assert.equal(build('image', { url: 'u' }).type, 'image');
});
test('链接默认用地址当标题', () => {
  assert.equal(build('link', { url: 'u' }).title, 'u');
});
test('链接可指定标题', () => {
  assert.equal(build('link', { url: 'u', title: 't' }).title, 't');
});
test('微信支持图片', () => {
  assert.equal(degrade({ type: 'image', url: 'u' }, 'wechat').content.type, 'image');
});
test('短信降级成文本', () => {
  assert.equal(degrade({ type: 'image', url: 'u' }, 'sms').content.type, 'text');
});
test('邮件把图片降成链接', () => {
  assert.equal(degrade({ type: 'image', url: 'u' }, 'email').content.type, 'link');
});
test('未知渠道降成文本', () => {
  assert.equal(degrade({ type: 'link', url: 'u' }, 'zzz').content.type, 'text');
});
test('回执带渠道', () => {
  assert.ok(receipt('sms', { type: 'text', text: 'a' }).key.startsWith('sms:'));
});
