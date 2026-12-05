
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
