
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemDriver } from '../src/mem-sqlite.mjs';
import { createMigrator, classifyStep, RecoveryRequiredError, JOURNAL_TABLE } from '../src/migrator.mjs';
import { opRecordMigrations, checksumOf } from '../src/op-record-migrations.mjs';

const chain = opRecordMigrations;

function seedOpRows(driver, n, { withTags = false, tagsNullIds = [] } = {}) {
  for (let i = 1; i <= n; i++) {
    driver.insert('op_record', {
      id: i,
      kind: `kind_${i % 7}`,
      title: `title_${i}`,
      detail: 'd'.repeat(16),
      payload: 'x'.repeat(200),
      created_at: 1_700_000_000 + i,
      ...(withTags ? { tags: tagsNullIds.includes(i) ? null : '[]' } : {}),
    });
  }
}

test('全新库按版本顺序跑完 v1..v4，事件顺序正确', () => {
  const driver = createMemDriver();
  const events = [];
  const m = createMigrator({ driver, migrations: chain, onProgress: (e) => events.push(e) });
  const result = m.migrate(4);
  assert.equal(result.toVersion, 4);
  assert.deepEqual(result.executed.map((s) => s.version), [1, 2, 3, 4]);
  assert.deepEqual(
    events.filter((e) => e.type === 'start').map((e) => e.version),
    [1, 2, 3, 4],
  );
  // 最终 schema 指纹
  assert.ok(driver.tableExists('op_record'));
  for (const c of ['actor', 'tags', 'checksum']) assert.ok(driver.columns('op_record').some((x) => x.name === c), `缺列 ${c}`);
  for (const ix of ['idx_op_created_at', 'idx_op_actor', 'idx_op_record_kind_created', 'idx_op_record_tags']) {
    assert.ok(driver.indexExists(ix), `缺索引 ${ix}`);
  }
  // journal 全部 applied
  for (let v = 1; v <= 4; v++) {
    const row = driver.findOne(JOURNAL_TABLE, (r) => r.version === v);
    assert.equal(row.status, 'applied', `journal v${v}`);
  }
});

test('跨多个版本升级：老用户停在 v1 带数据，只跑 v2/v3/v4 且数据无损', () => {
  const driver = createMemDriver();
  const m1 = createMigrator({ driver, migrations: chain });
  m1.migrate(1);
  seedOpRows(driver, 12);
  const before = driver.count('op_record');
  const payloads = driver.all('op_record').map((r) => r.payload);

  const actions = [];
  const m2 = createMigrator({
    driver,
    migrations: chain,
    onProgress: (e) => { if (e.type === 'done') actions.push({ v: e.version, action: e.action }); },
  });
  const result = m2.migrate(4);
  assert.deepEqual(result.executed.map((s) => s.version), [2, 3, 4], '中间版本必须全部跑一遍');
  assert.equal(driver.getUserVersion(), 4);
  assert.equal(driver.count('op_record'), before, '行数不变');
  assert.deepEqual(driver.all('op_record').map((r) => r.payload), payloads, '原数据不丢');
  const rows = driver.all('op_record');
  assert.ok(rows.every((r) => r.tags === '[]'), 'v3 回填完整');
  assert.ok(rows.every((r) => typeof r.checksum === 'string' && r.checksum.startsWith('c')), 'v4 校验和完整');
  assert.equal(rows[0].checksum, checksumOf(rows[0]));
  assert.ok(actions.every((a) => a.action === 'apply'));

  // 再跑一次是 no-op
  const again = m2.migrate(4);
  assert.deepEqual(again.executed, []);
});

test('注册顺序乱序也按版本号升序执行', () => {
  const order = [];
  const mk = (version) => ({
    version, name: `v${version}`,
    up: (ctx) => { order.push(version); ctx.setUserVersion(version); },
  });
  const driver = createMemDriver();
  const m = createMigrator({ driver, migrations: [mk(3), mk(1), mk(2)] });
  m.migrate();
  assert.deepEqual(order, [1, 2, 3]);
});

test('重复版本与非法版本注册即报错', () => {
  const driver = createMemDriver();
  assert.throws(
    () => createMigrator({ driver, migrations: [{ version: 1, up() {} }, { version: 1, up() {} }] }),
    /重复/,
  );
  assert.throws(() => createMigrator({ driver, migrations: [{ version: 0, up() {} }] }), /正整数/);
  assert.throws(() => createMigrator({ driver, migrations: [{ version: 1 }] }), /up/);
});

test('Case A：事务内失败 -> 整体回滚、版本不前进、无半成品；重启后 redo 成功', () => {
  const driver = createMemDriver();
  // 先把 v1/v2 落到库（模拟用户已在 v2）
  createMigrator({ driver, migrations: chain }).migrate(2);
  assert.equal(driver.getUserVersion(), 2);

  const failingV3 = {
    version: 3,
    name: 'bad_v3',
    expect: { columns: { op_record: ['tags'] }, indexes: ['idx_tmp_half'] },
    up(ctx) {
      ctx.addColumn('op_record', { name: 'tags', type: 'TEXT' });
      ctx.createIndex('idx_tmp_half', 'op_record', ['tags']);
      throw new Error('simulated crash inside tx');
    },
  };
  const mBad = createMigrator({ driver, migrations: [...chain.slice(0, 2), failingV3] });
  assert.throws(() => mBad.migrate(3), /事务已回滚/);

  // 事务原子回滚：版本号仍是 2，v3 的列和索引都不存在
  assert.equal(driver.getUserVersion(), 2);
  assert.ok(!driver.columns('op_record').some((c) => c.name === 'tags'));
  assert.ok(!driver.indexExists('idx_tmp_half'));
  // 事务外的意图标记留痕：attempting / attempt=1
  const marker = driver.findOne(JOURNAL_TABLE, (r) => r.version === 3);
  assert.equal(marker.status, 'attempting');
  assert.equal(marker.attempt, 1);

  // 模拟下次启动：新 migrator（等价新进程），v3 换成正确脚本并带上 v4
  const events = [];
  const mOk = createMigrator({ driver, migrations: chain, onProgress: (e) => events.push(e) });
  const result = mOk.migrate(4);
  const v3step = result.executed.find((s) => s.version === 3);
  assert.equal(v3step.action, 'redo-in-tx', '无残留 + attempting 标记 => Case A 重跑');
  assert.equal(result.executed.find((s) => s.version === 4).action, 'apply');
  assert.equal(driver.getUserVersion(), 4);
  assert.ok(driver.indexExists('idx_op_record_tags'));
  const done = driver.findOne(JOURNAL_TABLE, (r) => r.version === 3);
  assert.equal(done.status, 'applied');
  assert.ok(events.some((e) => e.type === 'progress' && e.version === 3), '迁移内进度回调透传');
});

test('Case B：旧版无事务迁移留下半成品（版本=3、tags 列在但回填一半）-> 幂等 repair 前滚', () => {
  const driver = createMemDriver();
  createMigrator({ driver, migrations: chain }).migrate(2);
  seedOpRows(driver, 6);
  // 模拟旧版脚本：加了 tags 列但只回填了一半，然后把版本号改成 3（坑一的坏法）
  driver.addColumn('op_record', { name: 'tags', type: 'TEXT' }); // 无默认 -> 既有行 NULL
  driver.update('op_record', (r) => r.id <= 2, { tags: '[]' });
  driver.setUserVersion(3);
  assert.equal(driver.getUserVersion(), 3);
  assert.equal(driver.find('op_record', (r) => r.tags == null).length, 4);

  const actions = [];
  const m = createMigrator({ driver, migrations: chain, onProgress: (e) => {
    if (e.type === 'start') actions.push(`${e.version}:${e.action}`);
  } });
  const plan = m.buildPlan(4);
  const v3 = plan.steps.find((s) => s.version === 3);
  assert.equal(v3.action, 'repair-forward');
  assert.equal(v3.trace, true);

  const result = m.migrate(4);
  assert.deepEqual(result.executed.map((s) => `${s.version}:${s.action}`), ['3:repair-forward', '4:apply']);
  assert.equal(driver.getUserVersion(), 4);
  assert.equal(driver.find('op_record', (r) => r.tags == null).length, 0);
  assert.ok(driver.all('op_record').every((r) => r.checksum));

  // repair 幂等：再次升级无步骤；手动再跑一次 v3 repair 也不报错、不重复写
  assert.deepEqual(m.migrate(4).executed, []);
  assert.equal(chain[2].repair(driver), 0);
});

test('Case B 但迁移没有 repair：抛 RecoveryRequiredError，不盲目重跑非幂等 up', async () => {
  const driver = createMemDriver({ userVersion: 3 });
  driver.createTable('op_record', [
    { name: 'id', type: 'INTEGER', primaryKey: true },
    { name: 'tags', type: 'TEXT' }, // 半成品残留
  ]);
  const damagedV3 = {
    version: 3, name: 'damaged',
    expect: { columns: { op_record: ['tags', 'extra'] } },
    up: (ctx) => ctx.addColumn('op_record', { name: 'extra', type: 'TEXT' }),
    // 故意不提供 repair
  };
  const m = createMigrator({ driver, migrations: [damagedV3] });
  await assert.rejects(() => Promise.resolve().then(() => m.migrate(3)), RecoveryRequiredError);
  assert.equal(driver.getUserVersion(), 3); // 没有被推进
  assert.ok(!driver.columns('op_record').some((c) => c.name === 'extra'));
});

test('classifyStep 四种分类', () => {
  assert.equal(classifyStep({ verifyOk: true, trace: false, journalStatus: null, userVersion: 0, version: 1 }), 'done');
  assert.equal(classifyStep({ verifyOk: false, trace: false, journalStatus: null, userVersion: 0, version: 1 }), 'apply');
  assert.equal(classifyStep({ verifyOk: false, trace: false, journalStatus: 'attempting', userVersion: 2, version: 3 }), 'redo-in-tx');
  assert.equal(classifyStep({ verifyOk: false, trace: true, journalStatus: 'attempting', userVersion: 2, version: 3 }), 'repair-forward');
  assert.equal(classifyStep({ verifyOk: false, trace: false, journalStatus: null, userVersion: 3, version: 3 }), 'repair-forward', '版本号已前进但校验不过 = 事务外痕迹');
});

test('adopt：目标对象已存在且校验通过、仅版本号落后时，只补版本不重跑 up', () => {
  const driver = createMemDriver();
  // 先用链正常建到 v1（表+索引+journal 都在），再把版本号拨回 0，
  // 模拟「结构已就位但 user_version 丢失/未推进」的库。
  createMigrator({ driver, migrations: chain }).migrate(1);
  assert.equal(driver.getUserVersion(), 1);
  driver.setUserVersion(0);

  const m = createMigrator({ driver, migrations: chain });
  const plan = m.buildPlan(1);
  assert.equal(plan.steps[0].action, 'adopt');
  const result = m.migrate(1);
  assert.equal(result.executed[0].action, 'adopt');
  assert.equal(driver.getUserVersion(), 1);
  // 表仍只有一份（若错误重跑非幂等 createTable 会抛 "table already exists"）
  assert.equal(driver.count('op_record'), 0);
  assert.ok(driver.indexExists('idx_op_created_at'));
});

test('assess 给出耗时估计与前台/后台决策；run 可评估后执行', () => {
  const driver = createMemDriver();
  const m = createMigrator({ driver, migrations: chain });
  // 题目场景：几千~上万条操作记录、平均行宽约 1KB、3 个索引的重建
  const stats = { op_record: { rowCount: 8000, avgRowBytes: 1072 } };

  const small = m.assess({ target: 4, tableStats: stats });
  assert.equal(small.plan.steps.length, 4);
  assert.equal(small.decision.items.length, 4);
  assert.ok(small.decision.estimateMs > 0);
  assert.ok(small.decision.upperMs >= small.decision.estimateMs);
  assert.equal(small.decision.margin, 0.2);
  // 参考机（tmpfs 标定系数）上这个量级仍是几十毫秒 -> 前台预算内
  assert.equal(small.decision.mode, 'foreground');
  assert.equal(small.decision.mode === 'foreground', small.decision.upperMs <= small.decision.budgetMs);

  // 低端机探针 deviceScale=30（慢约 30 倍：弱核 + 闪存）-> 上界越过 1s 预算 -> 后台
  const slow = m.assess({ target: 4, tableStats: stats, deviceScale: 30 });
  assert.equal(slow.decision.mode, 'background');
  assert.match(slow.decision.reason, /后台/);

  // 预算压到 1ms 也强制后台
  const tight = m.assess({ target: 4, tableStats: stats, budgetMs: 1 });
  assert.equal(tight.decision.mode, 'background');

  // deviceScale 再大也必然后台（估计为正）
  const verySlow = m.assess({ target: 4, tableStats: stats, deviceScale: 100 });
  assert.equal(verySlow.decision.mode, 'background');

  // run：评估并真正执行
  const ran = m.run({ target: 4, tableStats: stats, deviceScale: 30 });
  assert.equal(ran.decision.mode, 'background');
  assert.equal(ran.result.toVersion, 4);
});

test('进度回调里 report 的 pct 被钳制到 0..1', () => {
  const driver = createMemDriver();
  const events = [];
  const weird = [{
    version: 1, name: 'weird',
    up(ctx, report) { report(5, 'over'); report(-2, 'under'); },
  }];
  const m = createMigrator({ driver, migrations: weird, onProgress: (e) => events.push(e) });
  m.migrate(1);
  const pcts = events.filter((e) => e.type === 'progress').map((e) => e.pct);
  assert.deepEqual(pcts, [1, 0]);
});
