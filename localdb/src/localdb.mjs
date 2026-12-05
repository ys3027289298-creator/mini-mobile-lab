
// 本地数据库：版本迁移、事务、upsert、查询
export function createDB(initial = { tables: {}, version: 0 }) {
  let data = JSON.parse(JSON.stringify(initial));
  const migrations = [];
  let inTx = null;
  return {
    migrate(fn) { migrations.push(fn); return this; },
    runMigrations(target) {
      while (data.version < target) {
        const next = data.version + 1;
        const fn = migrations[next - 1];
        data = fn ? fn(data) : { ...data, version: next };
        data.version = next;
      }
      return data.version;
    },
    get version() { return data.version; },
    begin() {
      if (inTx) throw new Error('already in transaction');
      inTx = JSON.parse(JSON.stringify(data));
      return true;
    },
    commit() { if (!inTx) throw new Error('no transaction'); data = inTx; inTx = null; },
    rollback() { if (!inTx) throw new Error('no transaction'); inTx = null; },
    table(name) {
      const src = inTx ?? data;
      src.tables ??= {};
      src.tables[name] ??= { rows: [], nextId: 1 };
      const t = src.tables[name];
      return {
        insert(row) { const r = { id: t.nextId++, ...row }; t.rows.push(r); return r; },
        upsert(row) {
          const i = t.rows.findIndex((x) => x.id === row.id);
          if (i >= 0) { t.rows[i] = { ...t.rows[i], ...row }; return t.rows[i]; }
          return this.insert(row);
        },
        find(pred) { return t.rows.filter(pred); },
        findOne(pred) { return t.rows.find(pred) ?? null; },
        all() { return [...t.rows]; },
        count() { return t.rows.length; },
      };
    },
  };
}
