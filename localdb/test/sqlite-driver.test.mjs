
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteDriver } from '../src/sqlite-driver.mjs';
import { createMigrator } from '../src/migrator.mjs';

// 记录 SQL 调用的假 SQLite 句柄：只实现适配器用到的 exec/prepare 接口，
// 并对 sqlite_master / PRAGMA user_version 做最小的状态模拟，
// 用于验证 SQL 生成、事务边界与引擎接线（真实 SQLite 语义由
// localdb/bench/calibrate_cost.py 与可选的 better-sqlite3 端到端验证覆盖）。
class FakeHandle {
  constructor() {
    this.execCalls = [];
    this.runCalls = [];
    this.tables = new Set();
    this.indexes = new Set();
    this.userVersion = 0;
    this.inTx = false;
  }
  exec(sql) {
    this.execCalls.push(sql);
    const s = sql.trim();
    if (s === 'BEGIN IMMEDIATE') { this.inTx = true; return; }
    if (s === 'COMMIT') { this.inTx = false; return; }
    if (s === 'ROLLBACK') { this.inTx = false; return; }
    const tv = /^PRAGMA user_version = (\d+)$/.exec(s);
    if (tv) { this.userVersion = Number(tv[1]); return; }
    let m = /CREATE TABLE (?:IF NOT EXISTS )?"([^"]+)"/.exec(s);
    if (m) { this.tables.add(m[1]); return; }
    m = /CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?"([^"]+)"/.exec(s);
    if (m) { this.indexes.add(m[1]); return; }
    // ALTER / DROP / RENAME 等在本测试里不做状态模拟
  }
  prepare(sql) {
    const self = this;
    return {
      run(...params) {
        self.runCalls.push({ sql, params });
        return { changes: 1, lastInsertRowid: 1 };
      },
      get(...params) {
        if (/^PRAGMA user_version/.test(sql)) return { user_version: self.userVersion };
        if (/sqlite_master/.test(sql)) {
          const name = params[0];
          const exists = self.tables.has(name) || self.indexes.has(name);
          return exists ? { x: 1 } : undefined;
        }
        return undefined;
      },
      all(..._params) {
        if (/PRAGMA table_info/.test(sql)) return [];
        if (/PRAGMA index_list/.test(sql)) return [];
        if (/SELECT \* FROM/.test(sql)) return [];
        return [];
      },
    };
  }
}

test('withTransaction 成功发 BEGIN IMMEDIATE/COMMIT，失败发 ROLLBACK 并透传原错', () => {
  const db = new FakeHandle();
  const d = createSqliteDriver(db);
  const ret = d.withTransaction((tx) => {
    assert.equal(tx.kind, 'sqlite');
    return 42;
  });
  assert.equal(ret, 42);
  assert.deepEqual(db.execCalls.slice(0, 2), ['BEGIN IMMEDIATE', 'COMMIT']);

  assert.throws(
    () => d.withTransaction(() => { throw new Error('boom'); }),
    /boom/,
  );
  assert.ok(db.execCalls.includes('ROLLBACK'));
  assert.equal(db.inTx, false);
});

test('user_version 读写走 PRAGMA，版本号整数内联', () => {
  const db = new FakeHandle();
  const d = createSqliteDriver(db);
  assert.equal(d.getUserVersion(), 0);
  d.setUserVersion(7);
  assert.equal(db.userVersion, 7);
  assert.ok(db.execCalls.includes('PRAGMA user_version = 7'));
  d.setUserVersion(2.9);
  assert.ok(db.execCalls.includes('PRAGMA user_version = 2'));
});

test('DDL 方法生成正确的 SQLite 语句（含 IF NOT EXISTS / 约束 / 引号）', () => {
  const db = new FakeHandle();
  const d = createSqliteDriver(db);
  d.createTable('op_record', [
    { name: 'id', type: 'INTEGER', primaryKey: true },
    { name: 'kind', type: 'TEXT', notNull: true },
    { name: 'tags', type: 'TEXT', notNull: true, default: '[]' },
  ]);
  const createSql = db.execCalls.find((s) => s.startsWith('CREATE TABLE'));
  assert.match(createSql, /CREATE TABLE "op_record" \(/);
  assert.match(createSql, /"id" INTEGER PRIMARY KEY/);
  assert.match(createSql, /"kind" TEXT NOT NULL/);
  assert.match(createSql, /"tags" TEXT NOT NULL DEFAULT '\[\]'/);

  d.createTable('op_record', [], { ifNotExists: true });
  assert.ok(db.execCalls.some((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "op_record"')));

  d.addColumn('op_record', { name: 'actor', type: 'TEXT' });
  assert.ok(db.execCalls.some((s) => s.includes('ALTER TABLE "op_record" ADD COLUMN "actor" TEXT')));

  d.createIndex('idx_actor', 'op_record', ['actor'], { unique: true, ifNotExists: true });
  assert.ok(db.execCalls.some((s) =>
    s === 'CREATE UNIQUE INDEX IF NOT EXISTS "idx_actor" ON "op_record" ("actor")'));

  assert.equal(d.tableExists('op_record'), true);
  assert.equal(d.indexExists('idx_actor'), true);
  assert.equal(d.tableExists('nope'), false);
});

test('upsert 生成 ON CONFLICT(key) DO UPDATE（journal 按 version 幂等）', () => {
  const db = new FakeHandle();
  const d = createSqliteDriver(db);
  d.upsert('_migration_journal', { version: 3, name: 'v3', status: 'applied', attempt: 1 }, 'version');
  const call = db.runCalls.find((c) => c.sql.includes('ON CONFLICT'));
  assert.ok(call);
  assert.match(call.sql, /INSERT INTO "_migration_journal" \("version", "name", "status", "attempt"\)/);
  assert.match(call.sql, /ON CONFLICT\("version"\) DO UPDATE SET "name" = excluded\."name", "status" = excluded\."status", "attempt" = excluded\."attempt"/);
  assert.deepEqual(call.params, [3, 'v3', 'applied', 1]);
});

test('引擎 + SQLite 适配器接线：事务边界内完成 DDL、版本号与 journal', () => {
  const db = new FakeHandle();
  const d = createSqliteDriver(db);
  const migration = {
    version: 1,
    name: 'init',
    expect: { tables: ['op_record'] },
    up(ctx) {
      ctx.createTable('op_record', [{ name: 'id', type: 'INTEGER', primaryKey: true }]);
      ctx.createIndex('idx_op', 'op_record', ['id']);
    },
  };
  const m = createMigrator({ driver: d, migrations: [migration] });
  const result = m.migrate(1);
  assert.equal(result.toVersion, 1);
  assert.equal(db.userVersion, 1);

  // 事务边界：BEGIN 在所有 DDL 之前，COMMIT 在最后
  const beginIdx = db.execCalls.indexOf('BEGIN IMMEDIATE');
  const commitIdx = db.execCalls.indexOf('COMMIT');
  assert.ok(beginIdx >= 0 && commitIdx > beginIdx);
  const txStatements = db.execCalls.slice(beginIdx + 1, commitIdx);
  assert.ok(txStatements.some((s) => s.includes('CREATE TABLE "op_record"')));
  assert.ok(txStatements.some((s) => s.includes('CREATE INDEX "idx_op"')));
  assert.ok(txStatements.includes('PRAGMA user_version = 1'));
  // journal 的 upsert 也在事务内（prepare run 无法直接排序到 exec 流，
  // 但引擎在 withTransaction 回调里调用 journalPut，runCalls 已记录 SQL）
  assert.ok(db.runCalls.some((c) => c.sql.includes('"_migration_journal"') && c.sql.includes('ON CONFLICT')));
});
