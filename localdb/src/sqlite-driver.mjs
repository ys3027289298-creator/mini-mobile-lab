// 生产 SQLite 驱动适配器：把同步 SQLite 句柄（better-sqlite3 的 Database，
// 或 Node 22+ 内置 node:sqlite 的 DatabaseSync——二者都是
// db.exec(sql) / db.prepare(sql).run|get|all(...) 风格）适配成
// migrator 需要的 driver/ctx 契约。
//
// 关键：迁移引擎的事务边界调用 withTransaction，这里发出
//   BEGIN IMMEDIATE; <迁移全部 DDL/DML + PRAGMA user_version=v + journal>; COMMIT;
// 任何一步抛错 -> ROLLBACK。SQLite 的 DDL 同样在事务内原子生效。
//
// 注意：findOne/update 这类带 JS 谓词的行操作只用于极小的 journal 表；
// 对业务大表做数据迁移时，请在迁移 up(ctx) 里直接用 ctx.exec(sql) 写 SQL
// （或 prepare 批量），不要把全表捞到 JS 里过滤。

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function sqlDefault(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  return `'${String(value).replace(/'/g, "''")}'`;
}

function columnDef(col) {
  let d = `${quoteIdent(col.name)} ${col.type ?? 'TEXT'}`;
  if (col.primaryKey) d += ' PRIMARY KEY';
  if (col.notNull) d += ' NOT NULL';
  if (col.default !== undefined) d += ` DEFAULT ${sqlDefault(col.default)}`;
  return d;
}

export function createSqliteDriver(db) {
  function stmt(sql) {
    return db.prepare(sql);
  }
  function run(sql, params = []) {
    return stmt(sql).run(...params);
  }
  function all(sql, params = []) {
    return stmt(sql).all(...params);
  }
  function get(sql, params = []) {
    return stmt(sql).get(...params);
  }

  const driver = {
    kind: 'sqlite',
    /** 原生句柄，迁移脚本可用 ctx.driver.db 取到后写复杂 SQL。 */
    db,

    /** 直接执行多条 SQL（迁移脚本的主入口）。 */
    exec(sql) {
      return db.exec(sql);
    },

    getUserVersion() {
      const row = get('PRAGMA user_version');
      return Number(row?.user_version ?? 0);
    },
    setUserVersion(v) {
      // PRAGMA 不支持参数绑定，版本号是整数，直接内联（已 floor + 非负）。
      db.exec(`PRAGMA user_version = ${Math.max(0, Math.floor(Number(v)))}`);
    },

    tableExists(name) {
      return !!get(
        "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?",
        [name],
      );
    },

    columns(table) {
      return all(`PRAGMA table_info(${quoteIdent(table)})`).map((c) => ({
        name: c.name,
        type: c.type,
        notNull: !!c.notnull,
        default: c.dflt_value,
        pk: c.pk ?? 0,
      }));
    },

    indexes(table) {
      return all(`PRAGMA index_list(${quoteIdent(table)})`).map((ix) => ({
        name: ix.name,
        unique: !!ix.unique,
        columns: all(`PRAGMA index_info(${quoteIdent(ix.name)})`)
          .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
          .map((x) => x.name),
      }));
    },

    indexExists(name) {
      return !!get(
        "SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?",
        [name],
      );
    },

    count(table) {
      return Number(get(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).n ?? 0);
    },

    createTable(name, columnsDefs = [], { ifNotExists = false } = {}) {
      db.exec(
        `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${quoteIdent(name)} ` +
          `(${columnsDefs.map(columnDef).join(', ')})`,
      );
    },

    addColumn(table, col, { ifNotExists = false } = {}) {
      if (ifNotExists && this.columns(table).some((c) => c.name === col.name)) return;
      db.exec(`ALTER TABLE ${quoteIdent(table)} ADD COLUMN ${columnDef(col)}`);
    },

    createIndex(indexName, table, cols, { unique = false, ifNotExists = false } = {}) {
      db.exec(
        `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${ifNotExists ? 'IF NOT EXISTS ' : ''}` +
          `${quoteIdent(indexName)} ON ${quoteIdent(table)} (${cols.map(quoteIdent).join(', ')})`,
      );
    },

    dropIndex(indexName) {
      db.exec(`DROP INDEX IF EXISTS ${quoteIdent(indexName)}`);
    },

    insert(table, row) {
      const keys = Object.keys(row);
      run(
        `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) ` +
          `VALUES (${keys.map(() => '?').join(', ')})`,
        keys.map((k) => row[k]),
      );
      return { ...row };
    },

    find(table, pred) {
      return all(`SELECT * FROM ${quoteIdent(table)}`).filter(pred);
    },
    findOne(table, pred) {
      return all(`SELECT * FROM ${quoteIdent(table)}`).find(pred) ?? null;
    },
    all(table) {
      return all(`SELECT * FROM ${quoteIdent(table)}`);
    },

    /** JS 谓词更新（仅适合小表/框架表）：按表的主键定位行。 */
    update(table, pred, patch) {
      const pk = this.primaryKey(table);
      const rows = all(`SELECT * FROM ${quoteIdent(table)}`).filter(pred);
      const keys = Object.keys(patch);
      for (const row of rows) {
        run(
          `UPDATE ${quoteIdent(table)} SET ${keys.map((k) => `${quoteIdent(k)} = ?`).join(', ')} ` +
            `WHERE ${quoteIdent(pk)} = ?`,
          [...keys.map((k) => patch[k]), row[pk]],
        );
      }
      return rows.length;
    },

    primaryKey(table) {
      return this.columns(table).find((c) => c.pk > 0)?.name ?? 'id';
    },

    upsert(table, row, key = 'id') {
      const cols = Object.keys(row);
      const updateCols = cols.filter((c) => c !== key);
      const setClause = updateCols
        .map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`)
        .join(', ');
      run(
        `INSERT INTO ${quoteIdent(table)} (${cols.map(quoteIdent).join(', ')}) ` +
          `VALUES (${cols.map(() => '?').join(', ')}) ` +
          (setClause ? `ON CONFLICT(${quoteIdent(key)}) DO UPDATE SET ${setClause}` : `ON CONFLICT(${quoteIdent(key)}) DO NOTHING`),
        cols.map((c) => row[c]),
      );
      return { ...row };
    },

    /** 逐行变换（小表/框架表用；大表回填请直接 exec 一条 SQL UPDATE）。 */
    mapRows(table, fn) {
      const pk = this.primaryKey(table);
      const rows = this.all(table);
      let n = 0;
      for (const row of rows) {
        const patch = fn({ ...row });
        if (patch && typeof patch === 'object' && Object.keys(patch).length) {
          const keys = Object.keys(patch);
          run(
            `UPDATE ${quoteIdent(table)} SET ${keys.map((k) => `${quoteIdent(k)} = ?`).join(', ')} ` +
              `WHERE ${quoteIdent(pk)} = ?`,
            [...keys.map((k) => patch[k]), row[pk]],
          );
          n++;
        }
      }
      return n;
    },

    /**
     * 表重建（SQLite 受限 ALTER 的标准序列）。
     * spec.columns：新表列定义；spec.selectExpr：从旧表拷贝的 SELECT 列表
     * （默认按新列名直拷，新增列需显式给表达式，如 "NULL AS actor, '[]' AS tags"）；
     * spec.indexes：重建后要创建的索引。
     */
    rebuildTable(table, spec) {
      const tmp = `${table}__rebuild_tmp`;
      const targetCols = spec.columns.map((c) => c.name);
      const selectExpr = spec.selectExpr ?? targetCols.map(quoteIdent).join(', ');
      this.createTable(tmp, spec.columns);
      db.exec(
        `INSERT INTO ${quoteIdent(tmp)} (${targetCols.map(quoteIdent).join(', ')}) ` +
          `SELECT ${selectExpr} FROM ${quoteIdent(table)}`,
      );
      db.exec(`DROP TABLE ${quoteIdent(table)}`);
      db.exec(`ALTER TABLE ${quoteIdent(tmp)} RENAME TO ${quoteIdent(table)}`);
      for (const ix of spec.indexes ?? []) {
        this.createIndex(ix.name, table, ix.columns, {
          unique: ix.unique ?? false,
          ifNotExists: ix.ifNotExists ?? false,
        });
      }
    },

    withTransaction(fn) {
      // IMMEDIATE 立即拿写锁，避免多连接下 deferred 事务升级死锁。
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn(driver);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 连接可能已断开；原始错误更重要。
        }
        throw err;
      }
    },
  };

  return driver;
}
