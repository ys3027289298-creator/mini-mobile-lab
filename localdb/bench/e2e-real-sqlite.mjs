#!/usr/bin/env node
// -*- coding: utf-8 -*-
// 真实 SQLite 端到端验证（可选依赖 better-sqlite3；仓库自检 `npm test` 不依赖它）。
//
// 运行：
//   npm i better-sqlite3            # 或在任意目录装好后把 node_modules 接进来
//   node localdb/bench/e2e-real-sqlite.mjs
//
// 覆盖：跨版本升级数据无损、事务内失败在真实 SQLite 上回滚后 redo、
// 旧版无事务半成品库走幂等 repair 前滚。用例数与断言同
// localdb/test/migrator.test.mjs 的内存驱动版本一致，但跑在原生 SQLite 上。

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createSqliteDriver } from '../src/sqlite-driver.mjs';
import { createMigrator } from '../src/migrator.mjs';
import { opRecordMigrations } from '../src/op-record-migrations.mjs';

let Database;
try {
  ({ default: Database } = await import('better-sqlite3'));
} catch {
  console.log('SKIP: 未安装 better-sqlite3（可选的真实 SQLite 端到端验证）。');
  console.log('      安装后运行：npm i better-sqlite3 && node localdb/bench/e2e-real-sqlite.mjs');
  process.exit(0);
}

function writableDir(p) {
  try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; }
}
const TMP_DIR = writableDir('/dev/shm') ? '/dev/shm' : os.tmpdir();

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};
const clean = (p) => {
  for (const suf of ['', '-wal', '-shm']) fs.rmSync(p + suf, { force: true });
};
const openDb = (p) => {
  const db = new Database(p);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  return db;
};
const seedOp = (db, n, pad = 512) => {
  db.exec(`CREATE TABLE IF NOT EXISTS op_record (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
    detail TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  const ins = db.prepare('INSERT INTO op_record (id,kind,title,detail,payload,created_at) VALUES (?,?,?,?,?,?)');
  const tx = db.transaction((rows) => { for (const r of rows) ins.run(...r); });
  tx(Array.from({ length: n }, (_, i) => [
    i + 1, `kind_${i % 7}`, `title_${i}`, 'd'.repeat(16), 'x'.repeat(pad), 1700000000 + i,
  ]));
};
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
const idxNames = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);

// ---------- 场景 1：v1 带 5000 行 -> 重开 -> 跨 v2/v3/v4 ----------
{
  const p = path.join(TMP_DIR, 'localdb-e2e-up.db');
  clean(p);
  let db = openDb(p);
  let driver = createSqliteDriver(db);
  createMigrator({ driver, migrations: opRecordMigrations }).migrate(1);
  seedOp(db, 5000);
  db.close();

  db = openDb(p);
  driver = createSqliteDriver(db);
  const m = createMigrator({ driver, migrations: opRecordMigrations });
  // seedOp 用 pad=512：实测平均行宽 ≈ 560B（文本列长度 + 16 行头）。
  // 这里不额外跑 AVG(LENGTH...) 探针——本脚本验证迁移功能，耗时模型由
  // bench/calibrate_cost.py 在独立标定网格上验证。
  const assess = m.assess({ target: 4, tableStats: { op_record: { rowCount: 5000, avgRowBytes: 560 } } });
  const t0 = performance.now();
  const res = m.migrate(4);
  const measuredMs = performance.now() - t0;

  check('S1 执行 v2/v3/v4', JSON.stringify(res.executed.map((s) => s.version)) === '[2,3,4]', JSON.stringify(res.executed));
  check('S1 user_version=4', db.prepare('PRAGMA user_version').get().user_version === 4);
  const c = cols(db, 'op_record');
  check('S1 新列齐全', ['actor', 'tags', 'checksum'].every((x) => c.includes(x)), c.join(','));
  const ix = idxNames(db);
  check('S1 索引齐全（含重建后保留的 v1/v2 索引）',
    ['idx_op_created_at', 'idx_op_actor', 'idx_op_record_kind_created', 'idx_op_record_tags'].every((x) => ix.includes(x)),
    ix.join(','));
  check('S1 行数仍为 5000', db.prepare('SELECT COUNT(*) n FROM op_record').get().n === 5000);
  check('S1 tags 全部回填', db.prepare('SELECT COUNT(*) n FROM op_record WHERE tags IS NULL').get().n === 0);
  check('S1 checksum 全部非空', db.prepare("SELECT COUNT(*) n FROM op_record WHERE checksum IS NULL OR checksum = ''").get().n === 0);
  check('S1 原 payload 保留', db.prepare('SELECT LENGTH(payload) l FROM op_record WHERE id=1').get().l === 512);
  check('S1 journal applied', [2, 3, 4].every((v) => db.prepare('SELECT status FROM _migration_journal WHERE version=?').get(v)?.status === 'applied'));
  console.log(`S1 耗时 实测 ${measuredMs.toFixed(1)}ms / 模型估计 ${assess.decision.estimateMs}ms / 上界 ${assess.decision.upperMs}ms / ${assess.decision.mode}`);
  db.close();
  clean(p);
}

// ---------- 场景 2：事务内失败 -> 真 SQLite 回滚 -> 重开 redo ----------
{
  const p = path.join(TMP_DIR, 'localdb-e2e-a.db');
  clean(p);
  let db = openDb(p);
  let driver = createSqliteDriver(db);
  createMigrator({ driver, migrations: opRecordMigrations }).migrate(2);
  seedOp(db, 1000, 256);

  const failingV3 = {
    version: 3, name: 'bad',
    expect: { columns: { op_record: ['tags'] } },
    up(ctx) {
      ctx.addColumn('op_record', { name: 'tags', type: 'TEXT' });
      ctx.createIndex('idx_half', 'op_record', ['tags']);
      throw new Error('simulated crash inside tx');
    },
  };
  const bad = createMigrator({ driver, migrations: [...opRecordMigrations.slice(0, 2), failingV3] });
  let threw = null;
  try { bad.migrate(3); } catch (e) { threw = e; }
  check('S2 失败向上抛出', /事务已回滚/.test(threw?.message ?? ''), threw?.message);
  check('S2 user_version 仍是 2', db.prepare('PRAGMA user_version').get().user_version === 2);
  check('S2 tags 列被回滚', !cols(db, 'op_record').includes('tags'));
  check('S2 半成品索引被回滚', !idxNames(db).includes('idx_half'));
  check('S2 journal 留 attempting', db.prepare("SELECT status FROM _migration_journal WHERE version=3").get()?.status === 'attempting');
  db.close();

  db = openDb(p);
  driver = createSqliteDriver(db);
  const ok = createMigrator({ driver, migrations: opRecordMigrations });
  const res = ok.migrate(4);
  check('S2 v3 分类 redo-in-tx', res.executed.find((s) => s.version === 3)?.action === 'redo-in-tx', JSON.stringify(res.executed));
  check('S2 最终到 v4', db.prepare('PRAGMA user_version').get().user_version === 4);
  check('S2 tags 回填完成', db.prepare('SELECT COUNT(*) n FROM op_record WHERE tags IS NULL').get().n === 0);
  db.close();
  clean(p);
}

// ---------- 场景 3：旧版无事务半成品（版本=3，回填一半）-> repair 前滚 ----------
{
  const p = path.join(TMP_DIR, 'localdb-e2e-b.db');
  clean(p);
  const db = openDb(p);
  seedOp(db, 2000, 256);
  db.exec('CREATE INDEX idx_op_created_at ON op_record(created_at)');
  db.exec('ALTER TABLE op_record ADD COLUMN actor TEXT');
  db.exec('CREATE INDEX idx_op_actor ON op_record(actor)');
  db.exec('ALTER TABLE op_record ADD COLUMN tags TEXT');
  db.exec("UPDATE op_record SET tags='[]' WHERE id <= 500");
  db.exec('PRAGMA user_version = 3');
  check('S3 前置 1500 行 tags NULL', db.prepare('SELECT COUNT(*) n FROM op_record WHERE tags IS NULL').get().n === 1500);
  db.close();

  const db2 = openDb(p);
  const driver = createSqliteDriver(db2);
  const m = createMigrator({ driver, migrations: opRecordMigrations });
  check('S3 v3 分类 repair-forward', m.buildPlan(4).steps.find((s) => s.version === 3)?.action === 'repair-forward');
  const res = m.migrate(4);
  const seq = res.executed.map((s) => `${s.version}:${s.action}`);
  check('S3 v3 repair、v4 前滚收敛', seq[0] === '3:repair-forward' && (seq[1] === '4:apply' || seq[1] === '4:repair-forward'), JSON.stringify(seq));
  check('S3 NULL tags 归零', db2.prepare('SELECT COUNT(*) n FROM op_record WHERE tags IS NULL').get().n === 0);
  check('S3 checksum 齐全', db2.prepare("SELECT COUNT(*) n FROM op_record WHERE checksum IS NULL OR checksum=''").get().n === 0);
  check('S3 索引齐全', ['idx_op_created_at', 'idx_op_actor', 'idx_op_record_kind_created', 'idx_op_record_tags']
    .every((x) => idxNames(db2).includes(x)), idxNames(db2).join(','));
  check('S3 行数不变', db2.prepare('SELECT COUNT(*) n FROM op_record').get().n === 2000);
  check('S3 重复升级 no-op', m.migrate(4).executed.length === 0);
  db2.close();
  clean(p);
}

console.log(`\nE2E RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
