// 内存版 SQLite 语义驱动（零依赖，供迁移引擎自检与演示）。
//
// 它实现迁移引擎的 driver/ctx 契约：
//   - 表/列/索引的最小关系模型；
//   - withTransaction 用快照实现原子边界：事务内任何步骤抛错，
//     全部 DDL/DML 回滚到事务开始前（等价于 SQLite 事务，包括 DDL 可事务化）；
//   - 事务外的方法调用即 autocommit（用于写迁移意图 journal 标记）。
//
// 生产环境请用 sqlite-driver.mjs 接 better-sqlite3 / node:sqlite /
// Android SQLite，契约完全一致；耗时标定见 bench/calibrate_cost.py（真实 SQLite）。

function clone(v) {
  return structuredClone(v);
}

function normalizeColumn(col) {
  return {
    name: String(col.name),
    type: String(col.type ?? 'TEXT'),
    primaryKey: !!col.primaryKey,
    notNull: !!col.notNull,
    default: col.default === undefined ? null : col.default,
  };
}

function quoteIdent(name) {
  return String(name).replace(/"/g, '""');
}

export function createMemDriver(seed = {}) {
  let state = {
    userVersion: Number(seed.userVersion ?? 0),
    tables: seed.state?.tables ? clone(seed.state.tables) : {},
  };
  let inTx = false;

  function tableObj(name) {
    const t = state.tables[name];
    if (!t) throw new Error(`no such table: ${name}`);
    return t;
  }

  const driver = {
    /** 驱动标识，便于日志/测试区分。 */
    kind: 'mem-sqlite',

    get inTransaction() {
      return inTx;
    },

    getUserVersion() {
      return state.userVersion;
    },
    setUserVersion(v) {
      state.userVersion = Math.max(0, Math.floor(Number(v)));
    },

    tableExists(name) {
      return Object.prototype.hasOwnProperty.call(state.tables, name);
    },

    columns(table) {
      if (!this.tableExists(table)) return [];
      return tableObj(table).columns.map((c) => ({ ...c }));
    },

    indexes(table) {
      if (!this.tableExists(table)) return [];
      return tableObj(table).indexes.map((ix) => ({
        name: ix.name,
        columns: [...ix.columns],
        unique: !!ix.unique,
      }));
    },

    indexExists(name) {
      return Object.values(state.tables).some((t) =>
        t.indexes.some((ix) => ix.name === name),
      );
    },

    count(table) {
      return this.tableExists(table) ? tableObj(table).rows.length : 0;
    },

    createTable(name, columnsDefs = [], { ifNotExists = false } = {}) {
      if (this.tableExists(name)) {
        if (ifNotExists) return;
        throw new Error(`table already exists: ${name}`);
      }
      state.tables[name] = {
        columns: columnsDefs.map(normalizeColumn),
        rows: [],
        indexes: [],
      };
    },

    addColumn(table, col, { ifNotExists = false } = {}) {
      const t = tableObj(table);
      const c = normalizeColumn(col);
      if (t.columns.some((x) => x.name === c.name)) {
        if (ifNotExists) return;
        throw new Error(`duplicate column name: ${c.name} in ${table}`);
      }
      t.columns.push(c);
      // 已有行补默认值（NULL 或给定默认），与 SQLite ADD COLUMN 读默认值的效果一致。
      for (const row of t.rows) {
        if (!(c.name in row)) row[c.name] = c.default;
      }
    },

    createIndex(indexName, table, cols, { unique = false, ifNotExists = false } = {}) {
      const t = tableObj(table);
      if (t.indexes.some((ix) => ix.name === indexName)) {
        if (ifNotExists) return;
        throw new Error(`index already exists: ${indexName}`);
      }
      for (const c of cols) {
        if (!t.columns.some((col) => col.name === c)) {
          throw new Error(`index column does not exist: ${table}.${c}`);
        }
      }
      t.indexes.push({ name: indexName, table, columns: [...cols], unique: !!unique });
    },

    dropIndex(indexName) {
      for (const t of Object.values(state.tables)) {
        const i = t.indexes.findIndex((ix) => ix.name === indexName);
        if (i >= 0) {
          t.indexes.splice(i, 1);
          return;
        }
      }
    },

    insert(table, row) {
      const t = tableObj(table);
      const r = { ...row };
      for (const c of t.columns) {
        if (!(c.name in r) && c.default !== null) r[c.name] = c.default;
      }
      t.rows.push(r);
      return { ...r };
    },

    find(table, pred) {
      return tableObj(table).rows.filter((r) => pred(r)).map((r) => ({ ...r }));
    },

    findOne(table, pred) {
      const r = tableObj(table).rows.find((x) => pred(x));
      return r ? { ...r } : null;
    },

    all(table) {
      return tableObj(table).rows.map((r) => ({ ...r }));
    },

    update(table, pred, patch) {
      const t = tableObj(table);
      let n = 0;
      for (const row of t.rows) {
        if (pred(row)) {
          Object.assign(row, patch);
          n++;
        }
      }
      return n;
    },

    /** 按键 upsert（journal 用 key='version'）。 */
    upsert(table, row, key = 'id') {
      const t = tableObj(table);
      const i = t.rows.findIndex((r) => r[key] === row[key]);
      if (i >= 0) {
        Object.assign(t.rows[i], row);
        return { ...t.rows[i] };
      }
      return this.insert(table, row);
    },

    /** 逐行变换（数据回填用）；fn 返回 patch 对象或新行。 */
    mapRows(table, fn) {
      const t = tableObj(table);
      for (let i = 0; i < t.rows.length; i++) {
        const patch = fn({ ...t.rows[i] }, i);
        if (patch && typeof patch === 'object') Object.assign(t.rows[i], patch);
      }
      return t.rows.length;
    },

    /**
     * SQLite 表重建（ALTER TABLE 受限变更的标准 12 步在引擎侧的等价封装）：
     * 建新表 -> 逐行映射拷贝 -> 删旧表 -> 改名 -> 重建索引。
     * 整个过程在调用方事务内，失败随事务整体回滚。
     */
    rebuildTable(table, spec) {
      const old = tableObj(table);
      const tmpName = `${table}__rebuild_tmp`;
      if (this.tableExists(tmpName)) {
        state.tables[tmpName] = { columns: [], rows: [], indexes: [] };
        delete state.tables[tmpName];
      }
      this.createTable(tmpName, spec.columns ?? old.columns);
      const tmp = tableObj(tmpName);
      for (const row of old.rows) {
        const mapped = spec.mapRow ? spec.mapRow({ ...row }) : { ...row };
        tmp.rows.push({ ...mapped });
      }
      // 删旧表（连同其索引），新表改名顶替。
      delete state.tables[table];
      tmp.indexes = [];
      state.tables[table] = tmp;
      delete state.tables[tmpName];
      for (const ix of spec.indexes ?? []) {
        this.createIndex(ix.name, table, ix.columns, {
          unique: ix.unique ?? false,
          ifNotExists: ix.ifNotExists ?? false,
        });
      }
    },

    /**
     * 事务边界（唯一的迁移事务边界由迁移引擎调用）：
     * 进入时快照，正常返回提交；抛错则把整个状态恢复到快照（回滚）并继续抛。
     * 这与 SQLite 中 BEGIN...COMMIT/ROLLBACK 对 DDL+DML 的原子性一致。
     */
    withTransaction(fn) {
      if (inTx) throw new Error('mem-driver: nested transaction is not supported');
      const snapshot = clone(state);
      inTx = true;
      try {
        const result = fn(driver);
        inTx = false;
        return result;
      } catch (err) {
        state = snapshot; // 整体回滚：DDL/DML/版本号全部回到事务前
        inTx = false;
        throw err;
      }
    },

    /** 测试辅助：导出/恢复完整状态（模拟进程重启时的持久化文件）。 */
    _snapshot() {
      return clone(state);
    },
    _restore(snap) {
      state = clone(snap);
      inTx = false;
    },

    /** 测试辅助：构造原生 SQL 句柄式接口不需要；保留标识符转义供适配器参考。 */
    _quoteIdent: quoteIdent,
  };

  return driver;
}
