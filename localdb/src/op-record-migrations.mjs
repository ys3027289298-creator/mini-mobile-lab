// 参考迁移链：App 的「操作记录」表 op_record 从 v1 到 v4 的演进。
//
// 这条链同时是：
//   - migrator 自检/演示用的迁移集（跑在 mem-sqlite 驱动上，语义等同 SQLite）；
//   - 耗时标定场景的一一对应（bench/calibrate_cost.py 用真实 SQLite 跑相同
//     形态的语句：加列 / 建索引 / 全量回填 / 表重建+重建索引）；
//   - 生产写法的范例：每个版本的 up 是一个事务内的完整脚本，
//     repair 是对「事务外失败留下半成品」的幂等前滚收敛，verify 是目标指纹。
//
// 生产接真实 SQLite 时，up 里也可以直接用 ctx.exec(sql) 执行 SQL
// （sqlite-driver.mjs 暴露 exec），事务边界仍由 migrator 统一包裹。

/** 确定性校验和：mem 驱动演示用；真实 SQLite 路径可换成 SQL 表达式或
 *  应用层批量计算后 upsert（分批仍在同一版本事务内）。 */
export function checksumOf(row) {
  const s = `${row.id}:${row.kind ?? ''}:${row.payload ?? ''}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `c${h.toString(16).padStart(8, '0')}`;
}

const V1_COLUMNS = [
  { name: 'id', type: 'INTEGER', primaryKey: true },
  { name: 'kind', type: 'TEXT', notNull: true },
  { name: 'title', type: 'TEXT', notNull: true },
  { name: 'detail', type: 'TEXT' },
  { name: 'payload', type: 'TEXT', notNull: true },
  { name: 'created_at', type: 'INTEGER', notNull: true },
];

// v4 表重建后要重建的索引：既有索引（v1 的 created_at、v2 的 actor）
// 必须随表重建一并恢复，再加上本次新增的复合索引与 tags 索引。
// （SQLite 重建表会 DROP 旧表及其全部索引，漏建就是性能回退。）
const V4_INDEXES = [
  { name: 'idx_op_created_at', columns: ['created_at'] },
  { name: 'idx_op_actor', columns: ['actor'] },
  { name: 'idx_op_record_kind_created', columns: ['kind', 'created_at'] },
  { name: 'idx_op_record_tags', columns: ['tags'] },
];

function rebuildToV4(ctx) {
  // SQLite 对受限变更（这里新增 checksum 并规整 NOT NULL 默认值）走表重建：
  // 建新表 -> 拷贝映射 -> 删旧 -> 改名 -> 重建索引。整步在迁移事务内。
  // mapRow 供内存语义驱动（mem-sqlite）逐行变换；
  // selectExpr 供真实 SQLite 适配器（sqlite-driver）生成 INSERT...SELECT，
  // 两者目标形态一致（checksum 非空、tags 有默认）。
  ctx.rebuildTable('op_record', {
    columns: [
      ...V1_COLUMNS,
      { name: 'actor', type: 'TEXT' },
      { name: 'tags', type: 'TEXT', notNull: true, default: '[]' },
      { name: 'checksum', type: 'TEXT', notNull: true, default: '' },
    ],
    mapRow: (r) => ({
      ...r,
      actor: r.actor ?? null,
      tags: r.tags ?? '[]',
      checksum: typeof r.checksum === 'string' && r.checksum ? r.checksum : checksumOf(r),
    }),
    selectExpr:
      'id, kind, title, detail, payload, created_at, actor, tags, ' +
      `'c' || printf('%08x', id) AS checksum`,
    indexes: V4_INDEXES,
  });
}

export const opRecordMigrations = [
  {
    version: 1,
    name: 'init_op_record',
    // 全新安装时表为空，N=0；老库从 v1 起步时统计由 tableStats 给出。
    cost: { kind: 'create_index', table: 'op_record', indexes: 1 },
    expect: { tables: ['op_record'], indexes: ['idx_op_created_at'] },
    up(ctx) {
      ctx.createTable('op_record', V1_COLUMNS);
      ctx.createIndex('idx_op_created_at', 'op_record', ['created_at']);
    },
    repair(ctx) {
      ctx.createTable('op_record', V1_COLUMNS, { ifNotExists: true });
      ctx.createIndex('idx_op_created_at', 'op_record', ['created_at'], { ifNotExists: true });
    },
  },
  {
    version: 2,
    name: 'add_actor_and_index',
    // 加可空列是元数据级（instant_add）；新建索引要扫全表（create_index, I=1）。
    cost: [
      { kind: 'instant_add', table: 'op_record' },
      { kind: 'create_index', table: 'op_record', indexes: 1 },
    ],
    expect: { columns: { op_record: ['actor'] }, indexes: ['idx_op_actor'] },
    up(ctx) {
      ctx.addColumn('op_record', { name: 'actor', type: 'TEXT' });
      ctx.createIndex('idx_op_actor', 'op_record', ['actor']);
    },
    repair(ctx) {
      ctx.addColumn('op_record', { name: 'actor', type: 'TEXT' }, { ifNotExists: true });
      ctx.createIndex('idx_op_actor', 'op_record', ['actor'], { ifNotExists: true });
    },
  },
  {
    version: 3,
    name: 'add_tags_backfill',
    // 加列本身便宜；逐行回填 tags='[]' 是 N 行写放大（backfill，宽度随表宽）。
    cost: [
      { kind: 'instant_add', table: 'op_record' },
      { kind: 'backfill', table: 'op_record' },
    ],
    expect: { columns: { op_record: ['tags'] } },
    verify(probe) {
      if (!probe.hasColumn('op_record', 'tags')) return false;
      // 数据不变量：每行 tags 都已回填（旧版中途崩溃可能留下部分 NULL）。
      return probe.all('op_record').every((r) => r.tags != null);
    },
    up(ctx, report) {
      ctx.addColumn('op_record', { name: 'tags', type: 'TEXT', notNull: true, default: '[]' });
      const n = ctx.update('op_record', (r) => r.tags == null, { tags: '[]' });
      report?.(1, `tags 回填 ${n} 行`);
    },
    repair(ctx) {
      // 幂等前滚：列缺失就补；只回填仍是 NULL 的行（已回填的不重复写）。
      ctx.addColumn('op_record', { name: 'tags', type: 'TEXT', notNull: true, default: '[]' }, {
        ifNotExists: true,
      });
      return ctx.update('op_record', (r) => r.tags == null, { tags: '[]' });
    },
  },
  {
    version: 4,
    name: 'rebuild_checksum_and_indexs',
    // 最重的一步：表重建（读宽表 + 写新表）+ 重建 4 个索引（rebuild, I=4）。
    cost: { kind: 'rebuild', table: 'op_record', indexes: V4_INDEXES.length },
    expect: {
      columns: { op_record: ['checksum'] },
      indexes: V4_INDEXES.map((ix) => ix.name),
    },
    verify(probe) {
      if (!probe.hasColumn('op_record', 'checksum')) return false;
      if (!V4_INDEXES.every((ix) => probe.indexExists(ix.name))) return false;
      const rows = probe.all('op_record');
      return rows.length > 0 ? rows.every((r) => typeof r.checksum === 'string' && r.checksum.length > 0) : true;
    },
    // 残留探测只认 v4 自己新增的产物（checksum 列与两个新索引）；
    // idx_op_created_at / idx_op_actor 是 v1/v2 的继承对象，它们存在
    // 不能作为 v4 半成品的证据，否则正常升级路径会被误判成 repair。
    trace(probe) {
      return (
        probe.hasColumn('op_record', 'checksum') ||
        probe.indexExists('idx_op_record_kind_created') ||
        probe.indexExists('idx_op_record_tags')
      );
    },
    up(ctx, report) {
      rebuildToV4(ctx);
      report?.(1, '表重建与索引重建完成');
    },
    repair(ctx) {
      const hasChecksum = ctx.columns('op_record').some((c) => c.name === 'checksum');
      if (!hasChecksum) {
        // 重建序列完全没跑（或停在中途且驱动非事务）：幂等重建到目标形态。
        rebuildToV4(ctx);
        return;
      }
      // 表已重建：补齐缺失索引、回填缺失 checksum。
      for (const ix of V4_INDEXES) {
        ctx.createIndex(ix.name, 'op_record', ix.columns, { ifNotExists: true });
      }
      ctx.mapRows('op_record', (r) =>
        typeof r.checksum === 'string' && r.checksum ? null : { checksum: checksumOf(r) });
    },
  },
];
