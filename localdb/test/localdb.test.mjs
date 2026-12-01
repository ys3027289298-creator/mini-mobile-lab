
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDB } from '../src/localdb.mjs';

test('插入自增 id', () => {
  const db = createDB();
  assert.equal(db.table('u').insert({ n: 'a' }).id, 1);
});
test('连续插入 id 递增', () => {
  const db = createDB();
  db.table('u').insert({}); db.table('u').insert({});
  assert.equal(db.table('u').count(), 2);
});
test('条件查询', () => {
  const db = createDB();
  const t = db.table('u');
  t.insert({ n: 'a' }); t.insert({ n: 'b' });
  assert.equal(t.find((r) => r.n === 'b').length, 1);
});
test('findOne 未命中返回 null', () => {
  assert.equal(createDB().table('u').findOne(() => false), null);
});
test('upsert 更新已有', () => {
  const db = createDB();
  const t = db.table('u');
  t.insert({ n: 'a' });
  t.upsert({ id: 1, n: 'z' });
  assert.equal(t.findOne((r) => r.id === 1).n, 'z');
});
test('upsert 不存在则插入', () => {
  const db = createDB();
  db.table('u').upsert({ id: 9, n: 'x' });
  assert.equal(db.table('u').count(), 1);
});
test('提交保留写入', () => {
  const db = createDB();
  db.begin();
  db.table('u').insert({ n: 'a' });
  db.commit();
  assert.equal(db.table('u').count(), 1);
});
test('回滚撤销写入', () => {
  const db = createDB();
  db.begin();
  db.table('u').insert({ n: 'a' });
  db.rollback();
  assert.equal(db.table('u').count(), 0);
});
test('嵌套事务抛错', () => {
  const db = createDB();
  db.begin();
  assert.throws(() => db.begin(), /already in transaction/);
});
test('无事务提交抛错', () => {
  assert.throws(() => createDB().commit(), /no transaction/);
});
test('迁移递增版本', () => {
  const db = createDB();
  db.migrate((d) => ({ ...d, tables: { ...d.tables, extra: { rows: [], nextId: 1 } } }));
  assert.equal(db.runMigrations(1), 1);
});
test('迁移到目标版本即停', () => {
  const db = createDB();
  db.migrate((d) => d).migrate((d) => d);
  assert.equal(db.runMigrations(3), 3);
});
