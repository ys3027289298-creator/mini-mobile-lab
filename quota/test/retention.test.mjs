
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY_MS,
  DEFAULT_CAP_RATIO,
  DEFAULT_TYPE_WEIGHTS,
  RETENTION_LADDER,
  caliberMultiplier,
  cleanupMessages,
  createMessageStore,
  deviceCapBytes,
  executeCleanup,
  messageFootprint,
  planRetention,
  recoverCleanup,
  recordFootprint,
  retentionDaysForFrequency,
  retentionFingerprint,
  viewStateFor,
  withCalibratedCaliber,
} from '../src/retention.mjs';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0); // 固定基准时间，保证用例可复现
const dayAgo = (d) => NOW - d * DAY_MS;

function msg(overrides) {
  return {
    id: 'm',
    type: 'text',
    createdAt: NOW,
    bodyBytes: 100,
    attachmentBytes: 0,
    indexBytes: 30,
    tempBytes: 0,
    ...overrides,
  };
}

// ---------- 结论一：比例上限 ----------

test('比例上限：默认 10%，随可用空间线性变化', () => {
  assert.equal(DEFAULT_CAP_RATIO, 0.1);
  assert.equal(deviceCapBytes({ availableBytes: 1000 }), 100);
  assert.equal(deviceCapBytes({ availableBytes: 4_000_000_000 }), 400_000_000);
});

test('比例上限：自定义比例与 floor/ceiling 钳制', () => {
  assert.equal(deviceCapBytes({ availableBytes: 1000, ratio: 0.2 }), 200);
  assert.equal(deviceCapBytes({ availableBytes: 100, ratio: 0.1, floorBytes: 50 }), 50);
  assert.equal(deviceCapBytes({ availableBytes: 10_000, ratio: 0.5, ceilingBytes: 1200 }), 1200);
});

test('比例上限：非法参数报错', () => {
  assert.throws(() => deviceCapBytes({ availableBytes: -1 }), /非负/);
  assert.throws(() => deviceCapBytes({ availableBytes: 100, ratio: 0 }), /ratio/);
  assert.throws(() => deviceCapBytes({ availableBytes: 100, ratio: 1.2 }), /ratio/);
});

test('比例上限：小存储设备上限随可用空间缩小，不再是固定值', () => {
  const small = deviceCapBytes({ availableBytes: 4_000_000_000 });
  const large = deviceCapBytes({ availableBytes: 120_000_000_000 });
  assert.ok(small < large);
  assert.equal(large / small, 30); // 可用空间 30 倍 → 上限 30 倍
});

// ---------- 结论二：全口径计量 ----------

test('计量口径：正文+附件+索引+临时+元数据全部计入', () => {
  const f = recordFootprint(msg({ bodyBytes: 100, attachmentBytes: 2000, indexBytes: 600, tempBytes: 80, metaBytes: 64 }));
  assert.equal(f.totalBytes, 2844); // 100+2000+600+80+64
  const sum = messageFootprint([
    msg({ id: 'a', bodyBytes: 10, indexBytes: 3 }),
    msg({ id: 'b', bodyBytes: 90, indexBytes: 27 }),
  ]);
  assert.equal(sum.bodyBytes, 100);
  assert.equal(sum.indexBytes, 30);
  assert.equal(sum.totalBytes, 130);
});

test('计量口径：缺索引时按 30% 叠加校准，显式值优先', () => {
  const calibrated = withCalibratedCaliber([
    msg({ id: 'a', bodyBytes: 1000, attachmentBytes: 0, indexBytes: undefined }),
    msg({ id: 'b', bodyBytes: 100, attachmentBytes: 900, indexBytes: 999 }),
  ]);
  assert.equal(calibrated[0].indexBytes, 300); // 1000 * 0.3
  assert.equal(calibrated[1].indexBytes, 999); // 显式值不被覆盖
});

test('口径修正系数：叠加口径 1.30，占总量口径 10/7，两者相差在两成内', () => {
  const additive = caliberMultiplier({ basis: 'additive' });
  const shareOfTotal = caliberMultiplier({ basis: 'share-of-total' });
  assert.ok(Math.abs(additive - 1.3) < 1e-9);
  assert.ok(Math.abs(shareOfTotal - 10 / 7) < 1e-9);
  // 两种对「索引占三成」的解读互差约 9.9%，满足题面「误差不超过两成」
  assert.ok(shareOfTotal / additive - 1 < 0.2);
});

test('口径修正后清理触发更早：同样的固定上限，全口径占用先触顶', () => {
  // 旧口径只算正文+附件：1000；加 30% 索引后全口径 1300。上限 1200。
  const records = [msg({ id: 'a', bodyBytes: 1000, attachmentBytes: 0, indexBytes: 300 })];
  const oldUsed = messageFootprint(records).bodyBytes + messageFootprint(records).attachmentBytes;
  const fullUsed = messageFootprint(records).totalBytes;
  assert.equal(oldUsed, 1000);
  assert.equal(fullUsed, 1300);
  assert.ok(oldUsed <= 1200 && fullUsed > 1200);
});

// ---------- 频率 → 保留天数 ----------

test('保留天数阶梯：频率越低窗口越短', () => {
  assert.equal(retentionDaysForFrequency(0), 7);
  assert.equal(retentionDaysForFrequency(0.4), 7);
  assert.equal(retentionDaysForFrequency(1), 14);
  assert.equal(retentionDaysForFrequency(2.9), 14);
  assert.equal(retentionDaysForFrequency(3), 30);
  assert.equal(retentionDaysForFrequency(6.9), 30);
  assert.equal(retentionDaysForFrequency(7), 60);
  assert.equal(retentionDaysForFrequency(14), 90);
  assert.equal(retentionDaysForFrequency(999), 90);
  assert.equal(retentionDaysForFrequency('bad'), 7);
  const days = RETENTION_LADDER.map((s) => s.retentionDays);
  assert.deepEqual(days, [...days].sort((a, b) => a - b).reverse()); // 高频档天数单调不降
});

// ---------- 规划：时间窗口 ----------

test('时间策略：超窗消息进删除集，窗内保留', () => {
  const records = [
    msg({ id: 'old-text', type: 'text', createdAt: dayAgo(100), bodyBytes: 50, indexBytes: 15 }),
    msg({ id: 'new-text', type: 'text', createdAt: dayAgo(2), bodyBytes: 50, indexBytes: 15 }),
  ];
  const plan = planRetention(records, { now: NOW, retentionDays: 30, capBytes: 10_000_000 });
  assert.deepEqual(plan.keepIds, ['new-text']);
  assert.equal(plan.delete[0].id, 'old-text');
  assert.equal(plan.delete[0].reason, 'expired');
  assert.equal(plan.expiredCount, 1);
  assert.equal(plan.capacityEvictedCount, 0);
});

test('时间策略：即使容量充足，超窗记录照样清（频率定窗口）', () => {
  const records = [msg({ id: 'old', createdAt: dayAgo(200) })];
  const plan = planRetention(records, { now: NOW, viewFrequencyPerWeek: 0, availableBytes: 1e12 });
  assert.equal(plan.retentionDays, 7);
  assert.deepEqual(plan.keepIds, []);
  assert.equal(plan.delete[0].reason, 'expired');
});

// ---------- 规划：容量 + 类型权重（反例） ----------

test('类型权重反例：很多图片挤占容量时，文字全部保留、先删图片', () => {
  const records = [];
  // 10 张图片，每张全口径 200 字节（正文0+附件200+索引0+临时0），都在 30 天窗口内
  for (let i = 0; i < 10; i++) {
    records.push(msg({ id: `img-${i}`, type: 'image', createdAt: dayAgo(1), bodyBytes: 0, attachmentBytes: 200, indexBytes: 0 }));
  }
  // 5 条文字，每条 50 字节正文 + 15 索引
  for (let i = 0; i < 5; i++) {
    records.push(msg({ id: `text-${i}`, type: 'text', createdAt: dayAgo(1), bodyBytes: 50, attachmentBytes: 0, indexBytes: 15 }));
  }
  const plan = planRetention(records, { now: NOW, retentionDays: 30, capBytes: 1000 });
  const keptTexts = plan.keepIds.filter((id) => id.startsWith('text-'));
  const keptImages = plan.keepIds.filter((id) => id.startsWith('img-'));
  assert.equal(keptTexts.length, 5, '文字消息一条都不该被图片挤掉');
  assert.ok(keptImages.length < 10, '容量压力由图片承担');
  assert.ok(plan.delete.every((d) => d.type === 'image'), '容量驱逐只动低权重图片');
  assert.ok(plan.retainedBytes <= 1000, '保留集合必须回到上限以内');
  assert.equal(plan.capacityEvictedCount, 7); // 总占用 2325（文字 5×65 + 图片 10×200）
  assert.equal(plan.retainedBytes, 925); // 删 7×200=1400 → 2325-1400=925 ≤ 1000
});

test('类型权重：权重顺序 video 先于 image 先于 text', () => {
  const records = [
    msg({ id: 't', type: 'text', createdAt: dayAgo(1), bodyBytes: 100, indexBytes: 0 }),
    msg({ id: 'i', type: 'image', createdAt: dayAgo(1), attachmentBytes: 100, bodyBytes: 0, indexBytes: 0 }),
    msg({ id: 'v', type: 'video', createdAt: dayAgo(1), attachmentBytes: 100, bodyBytes: 0, indexBytes: 0 }),
  ];
  // 上限 150：总量 300，需删到 ≤150。排序 v(0.2) → i(0.35) → t(1.0)，先删 v 再删 i：
  // 删 v 后 200 > 150，再删 i 后 100 ≤ 150。
  const plan = planRetention(records, { now: NOW, retentionDays: 30, capBytes: 150 });
  assert.deepEqual(plan.delete.map((d) => d.id), ['v', 'i']);
  assert.deepEqual(plan.keepIds, ['t']);
});

test('确定性：同一份数据规划两次结果与指纹完全一致', () => {
  const records = [
    msg({ id: 'a', type: 'image', createdAt: dayAgo(40), attachmentBytes: 500, bodyBytes: 0 }),
    msg({ id: 'b', type: 'text', createdAt: dayAgo(3), bodyBytes: 200 }),
    msg({ id: 'c', type: 'video', createdAt: dayAgo(10), attachmentBytes: 900, bodyBytes: 0 }),
  ];
  const policy = { now: NOW, availableBytes: 10_000, capRatio: 0.1, viewFrequencyPerWeek: 4 };
  const p1 = planRetention(records, policy);
  const p2 = planRetention(records, policy);
  assert.deepEqual(p2, p1);
  assert.equal(retentionFingerprint(p1), retentionFingerprint(p2));
});

test('确定性：打乱输入顺序不改变保留集合与删除顺序', () => {
  const base = [
    msg({ id: 'a', type: 'text', createdAt: dayAgo(5), bodyBytes: 100, indexBytes: 30 }),
    msg({ id: 'b', type: 'image', createdAt: dayAgo(2), attachmentBytes: 400, bodyBytes: 0, indexBytes: 0 }),
    msg({ id: 'c', type: 'text', createdAt: dayAgo(20), bodyBytes: 100, indexBytes: 30 }),
    msg({ id: 'd', type: 'image', createdAt: dayAgo(20), attachmentBytes: 400, bodyBytes: 0, indexBytes: 0 }),
  ];
  const policy = { now: NOW, retentionDays: 30, capBytes: 500 };
  const p1 = planRetention(base, policy);
  const shuffled = [base[3], base[0], base[2], base[1]];
  const p2 = planRetention(shuffled, policy);
  assert.deepEqual(p2.keepIds, p1.keepIds);
  assert.deepEqual(p2.delete.map((d) => d.id), p1.delete.map((d) => d.id));
  assert.equal(p2.fingerprint, p1.fingerprint);
});

test('确定性：并列时 id 字典序兜底，删除顺序可复现', () => {
  const records = [
    msg({ id: 'z', type: 'image', createdAt: NOW, attachmentBytes: 100, bodyBytes: 0, indexBytes: 0 }),
    msg({ id: 'a', type: 'image', createdAt: NOW, attachmentBytes: 100, bodyBytes: 0, indexBytes: 0 }),
  ];
  const plan = planRetention(records, { now: NOW, retentionDays: 30, capBytes: 100 });
  // 总量 200，上限 100，删一条；权重/年龄/大小全并列 → id 小的 a 先删
  assert.deepEqual(plan.delete.map((d) => d.id), ['a']);
  assert.deepEqual(plan.keepIds, ['z']);
});

test('默认权重表覆盖常见类型且文字权重最高', () => {
  assert.ok(DEFAULT_TYPE_WEIGHTS.text > DEFAULT_TYPE_WEIGHTS.image);
  assert.ok(DEFAULT_TYPE_WEIGHTS.text > DEFAULT_TYPE_WEIGHTS.video);
  assert.ok(DEFAULT_TYPE_WEIGHTS.image > DEFAULT_TYPE_WEIGHTS.video);
});

// ---------- 原子清理 + 崩溃恢复 ----------

function seededStore() {
  const records = [
    msg({ id: 'keep', type: 'text', createdAt: dayAgo(1), bodyBytes: 100, indexBytes: 30 }),
    msg({ id: 'drop1', type: 'image', createdAt: dayAgo(40), attachmentBytes: 2000, bodyBytes: 0, indexBytes: 600 }),
    msg({ id: 'drop2', type: 'video', createdAt: dayAgo(50), attachmentBytes: 5000, bodyBytes: 0, indexBytes: 1500 }),
  ];
  const attachments = new Map([
    ['drop1', { bytes: 2000, path: 'attach/drop1.bin' }],
    ['drop2', { bytes: 5000, path: 'attach/drop2.mp4' }],
  ]);
  return { records, attachments };
}

test('原子清理正常路径：标记→删附件→墓碑，保留消息不动', () => {
  const { records, attachments } = seededStore();
  const store = createMessageStore({ records, attachments });
  const plan = planRetention(records, { now: NOW, retentionDays: 30, capBytes: 10_000_000 });
  assert.deepEqual(plan.delete.map((d) => d.id).sort(), ['drop1', 'drop2']);

  const result = executeCleanup(store, plan, { now: NOW });
  assert.deepEqual(result.completed.sort(), ['drop1', 'drop2']);

  for (const id of ['drop1', 'drop2']) {
    const r = store.get(id);
    assert.equal(r.state, 'cleaned');
    assert.equal(r.cleaning, false);
    assert.equal(store.attachmentPresent(id), false);
    const view = viewStateFor(r);
    assert.equal(view.state, 'cleaned');
    assert.match(view.label, /已清理/);
  }
  const kept = store.get('keep');
  assert.equal(kept.state ?? 'active', 'active');
  assert.equal(store.list().length, 3); // 两条变墓碑，行还在（轻量提示）
});

test('崩溃在置标记后：重开存储能看到标记，恢复收尾后无半成品', () => {
  const seed = seededStore();
  const store = createMessageStore(seed);
  const plan = planRetention(seed.records, { now: NOW, retentionDays: 30, capBytes: 10_000_000 });

  assert.throws(
    () => executeCleanup(store, plan, { now: NOW, crashAt: (phase, id) => { if (phase === 'marked' && id === 'drop1') throw new Error('process killed'); } }),
    /process killed/,
  );
  // 模拟进程重启：用快照重新装入
  const reopened = createMessageStore(store.snapshot());
  const half = reopened.get('drop1');
  assert.equal(half.cleaning, true);
  assert.equal(half.state, 'cleaning');
  assert.ok(reopened.attachmentPresent('drop1'), '崩溃在删附件之前，附件应还在');

  const recovery = recoverCleanup(reopened, { now: NOW + 1000 });
  // 驱逐序里 drop2(video) 先执行并已正常完成，drop1 在置标记后崩溃，所以只恢复 drop1
  assert.deepEqual(recovery.recovered, ['drop1']);
  assert.equal(reopened.get('drop1').state, 'cleaned');
  assert.equal(reopened.attachmentPresent('drop1'), false);
  assert.equal(recoverCleanup(reopened).count, 0, '恢复幂等');
  assert.equal(reopened.get('drop2').state, 'cleaned', '崩溃前已完整走完三阶段的条目保持墓碑');
  assert.equal(reopened.get('keep').state ?? 'active', 'active', '不在删除集的消息不受影响');
});

test('崩溃在删附件后：出现「消息在附件没了」窗口，恢复后转为已清理墓碑而非空白', () => {
  const seed = seededStore();
  const store = createMessageStore(seed);
  const plan = planRetention(seed.records, { now: NOW, retentionDays: 30, capBytes: 10_000_000 });
  // 驱逐序第一条是 drop2(video)；让它在附件已删、正文未删时被杀
  assert.deepEqual(plan.delete.map((d) => d.id)[0], 'drop2');

  assert.throws(
    () => executeCleanup(store, plan, { now: NOW, crashAt: (phase, id) => { if (phase === 'attachments_deleted' && id === 'drop2') throw new Error('killed'); } }),
    /killed/,
  );
  const reopened = createMessageStore(store.snapshot());
  const broken = reopened.get('drop2');
  assert.equal(broken.cleaning, true);
  assert.equal(reopened.attachmentPresent('drop2'), false, '附件已删、正文记录还在——旧两步法的故障窗口');
  // 恢复前读取路径不把它当普通消息渲染成空白，而是「正在清理」占位
  assert.equal(viewStateFor(broken, { attachmentPresent: false }).state, 'cleaning');

  const recovery = recoverCleanup(reopened);
  assert.deepEqual(recovery.recovered, ['drop2']);
  const finalized = reopened.get('drop2');
  assert.equal(finalized.state, 'cleaned');
  assert.equal(finalized.cleaning, false);
  assert.equal(viewStateFor(finalized).label, '该消息已清理');
  // 另一条 drop1 还没轮到，仍是 active
  assert.equal(reopened.get('drop1').state ?? 'active', 'active');
});

test('恢复扫描把多条 cleaning 半成品一次性收尾，且无 attachment_missing 活消息残留', () => {
  const seed = seededStore();
  const store = createMessageStore(seed);
  // 手工构造「两条都已置标记、附件都已删、进程被杀」的重启现场
  store.markCleaning('drop1');
  store.io.deleteAttachment('drop1');
  store.markCleaning('drop2');
  store.io.deleteAttachment('drop2');

  const recovery = recoverCleanup(store);
  assert.equal(recovery.count, 2);
  assert.deepEqual(recovery.recovered.sort(), ['drop1', 'drop2']);
  for (const id of ['drop1', 'drop2']) {
    const r = store.get(id);
    assert.equal(r.state, 'cleaned');
    assert.equal(r.cleaning, false);
    assert.equal(store.attachmentPresent(id), false);
  }
  assert.ok(store.list().every((r) => r.state !== 'cleaning' && r.cleaning !== true));
  const inconsistent = store.list().filter(
    (r) => r.state === 'active' && viewStateFor(r, { attachmentPresent: store.attachmentPresent(r.id) }).state === 'attachment_missing',
  );
  assert.equal(inconsistent.length, 0);
});

test('崩溃恢复端到端：两次独立清理保留集合相同，二次清理不再删任何消息', () => {
  const seedRecords = seededStore().records;
  const policy = { now: NOW, retentionDays: 30, capBytes: 10_000_000 };

  // 第一次完整清理（全新存储）
  const run1 = cleanupMessages(seedRecords, policy);
  const keptAfterFirst = run1.plan.keepIds;
  assert.deepEqual(keptAfterFirst, ['keep']);

  // 同一份原始数据再清理一次（另一个全新存储）→ 保留集合必须相同
  const run2 = cleanupMessages(seedRecords, policy);
  assert.deepEqual(run2.plan.keepIds, keptAfterFirst);
  assert.equal(run2.plan.fingerprint, run1.plan.fingerprint);

  // 在第一次清理后的存储上再跑一次规划：墓碑被排除，保留集合不变，且没有新删除
  const planAgain = planRetention(run1.store.list(), policy);
  assert.deepEqual(planAgain.keepIds, keptAfterFirst);
  assert.equal(planAgain.delete.length, 0);

  // 对同一存储重复执行同一计划：已清理条目跳过，不报错、不产生新状态
  const replay = executeCleanup(run1.store, run1.plan, { now: NOW });
  assert.equal(replay.completed.length, 0);
  assert.equal(replay.skipped.length, 2);
});

test('读取视图：active 消息附件缺失被识别为 attachment_missing 缺陷态', () => {
  const r = msg({ id: 'x', type: 'image', attachmentBytes: 100 });
  assert.equal(viewStateFor(r, { attachmentPresent: true }).state, 'ready');
  const missing = viewStateFor(r, { attachmentPresent: false });
  assert.equal(missing.state, 'attachment_missing');
  assert.equal(missing.openable, false);
  assert.equal(viewStateFor(null).state, 'missing');
});
