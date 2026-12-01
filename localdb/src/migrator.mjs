// SQLite 版本迁移引擎（坑一 + 坑三的核心）。
//
// 三条硬规则：
//  1. 版本按 version 升序执行；用户从旧版本跨越多级时，中间每个版本都跑一遍
//     （buildPlan 选出所有 version > 当前 user_version 且 <= target 的迁移）。
//  2. 【事务边界 = 一个迁移版本】：每个版本的全部 DDL + 数据回填 +
//     `PRAGMA user_version = v` + journal 置 applied 在同一个驱动事务里提交。
//     SQLite 的 DDL 可事务化，中途崩溃/抛错 -> 整个版本原子回滚，
//     绝不会出现“版本号已改、表没建完”。
//  3. 【只前滚、不回退】：旧版 App 代码不在包里，无法把库退回旧 schema。
//     启动时按“失败点是否在事务内”分两条恢复路径（见 classifyStep）：
//       - 事务内失败：事务已原子回滚、无半成品痕迹 -> 同版本重跑 up（redo）；
//       - 事务外失败（旧版无事务迁移留下的半成品、提交后收尾失败、
//         不可事务语句）：探测到残留对象/数据或版本号已前进但校验不过
//         -> 执行该版本幂等的 repair 前滚收敛，verify 通过后推进版本。
//
// driver/ctx 契约见 mem-sqlite.mjs（内存语义驱动，测试用）与
// sqlite-driver.mjs（接 better-sqlite3 / node:sqlite 的生产适配器）。

import { planExecution } from './cost-model.mjs';

export const JOURNAL_TABLE = '_migration_journal';

export class MigrationError extends Error {
  constructor(message, options = {}) {
    const { cause, ...details } = options;
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MigrationError';
    Object.assign(this, details);
  }
}

/** Case B 探测到半成品但迁移没有提供幂等 repair：不能瞎跑非幂等 up，
 *  交上层进入安全模式（备份/导出/上报），等待带 repair 的新版本前滚。 */
export class RecoveryRequiredError extends MigrationError {
  constructor({ version, name, reason }) {
    super(
      `迁移 v${version}「${name}」处于事务外失败的半成品状态，且未提供幂等 repair：${reason}`,
      { code: 'RECOVERY_REQUIRED', version, migrationName: name },
    );
    this.name = 'RecoveryRequiredError';
  }
}

/** 构造传给 verify/trace 的只读探测面。 */
export function createProbe(driver) {
  return {
    driver,
    tableExists: (name) => driver.tableExists(name),
    columns: (table) => driver.columns(table),
    hasColumn: (table, column) =>
      driver.columns(table).some((c) => c.name === column),
    indexes: (table) => driver.indexes(table),
    indexExists: (name) => driver.indexExists(name),
    count: (table) => driver.count(table),
    all: (table) => driver.all(table),
    findOne: (table, pred) => driver.findOne(table, pred),
  };
}

function defaultExpectOk(migration, probe) {
  const e = migration.expect ?? {};
  for (const t of e.tables ?? []) {
    if (!probe.tableExists(t)) return false;
  }
  for (const [table, cols] of Object.entries(e.columns ?? {})) {
    for (const col of cols) {
      if (!probe.hasColumn(table, col)) return false;
    }
  }
  for (const ix of e.indexes ?? []) {
    if (!probe.indexExists(ix)) return false;
  }
  return true;
}

/** 迁移是否声明了目标状态校验（verify 函数或非空 expect 指纹）。 */
export function hasVerification(migration) {
  if (typeof migration?.verify === 'function') return true;
  const e = migration?.expect;
  if (!e) return false;
  return (
    (e.tables?.length ?? 0) > 0 ||
    Object.keys(e.columns ?? {}).length > 0 ||
    (e.indexes?.length ?? 0) > 0
  );
}

/** 校验迁移是否已达到目标状态（verify 优先，否则用 expect 指纹）。
 *  未声明任何校验时返回 declared:false、ok:false——调用方按「版本号权威」处理。 */
export function verifyMigration(migration, probe) {
  try {
    if (typeof migration.verify === 'function') {
      return { ok: !!migration.verify(probe), declared: true, error: null };
    }
    if (hasVerification(migration)) {
      return { ok: defaultExpectOk(migration, probe), declared: true, error: null };
    }
    return { ok: false, declared: false, error: null };
  } catch (err) {
    return { ok: false, declared: true, error: err };
  }
}

/** 该版本的迁移产物是否已有任何残留（用于判断失败点是否落在事务外）。 */
export function migrationTrace(migration, probe) {
  if (typeof migration.trace === 'function') {
    try {
      return !!migration.trace(probe);
    } catch {
      return true; // 探测本身出错，按“有残留”保守走 repair
    }
  }
  const e = migration.expect ?? {};
  return (
    (e.tables ?? []).some((t) => probe.tableExists(t)) ||
    Object.entries(e.columns ?? {}).some(([t, cols]) =>
      cols.some((c) => probe.hasColumn(t, c)),
    ) ||
    (e.indexes ?? []).some((ix) => probe.indexExists(ix))
  );
}

/**
 * 恢复分类（纯函数，便于单测）。
 *
 * @param {object} s
 * @param {boolean} s.verifyOk      目标状态校验是否通过
 * @param {boolean} s.trace        是否存在本版本的任何残留对象/数据
 * @param {string|null} s.journalStatus  journal 中该版本的状态（attempting/applied/...）
 * @param {number} s.userVersion    SQLite PRAGMA user_version
 * @param {number} s.version       待判定的迁移版本
 * @returns {'done'|'apply'|'redo-in-tx'|'repair-forward'}
 */
export function classifyStep({ verifyOk, trace, journalStatus, userVersion, version }) {
  if (verifyOk) return 'done';
  // 事务外失败的持久痕迹：半成品对象/数据残留，或版本号已被推进但校验不过。
  // 旧版无事务迁移最典型的坏法就是“版本号改了、表没建完”，落在这里。
  if (trace || userVersion >= version) return 'repair-forward';
  // 无任何残留：事务内失败已被 SQLite 原子回滚。
  // journal 的 attempting 标记是事务外写下的意图记录，可作为 Case A 的旁证。
  if (journalStatus === 'attempting' || journalStatus === 'failed') return 'redo-in-tx';
  // 全新库/老库第一次升到该版本。
  return 'apply';
}

export function createMigrator({ driver, migrations = [], onProgress = () => {}, now = () => Date.now() } = {}) {
  if (!driver) throw new Error('createMigrator: driver 必填');
  const registry = new Map();

  function register(m) {
    if (!m || !Number.isInteger(m.version) || m.version <= 0) {
      throw new Error('迁移必须有正整数 version');
    }
    if (typeof m.up !== 'function') {
      throw new Error(`迁移 v${m.version} 缺少 up(ctx) 函数`);
    }
    if (registry.has(m.version)) {
      throw new Error(`迁移版本重复: v${m.version}`);
    }
    registry.set(m.version, m);
  }

  for (const m of migrations) register(m);

  function emit(event) {
    try {
      onProgress(event);
    } catch {
      // 进度回调出错不应影响迁移本身
    }
  }

  const sorted = () => [...registry.values()].sort((a, b) => a.version - b.version);
  const maxVersion = () => Math.max(0, ...registry.keys());

  // ---- journal（框架自己的迁移意图/状态表，普通表，随迁移事务一起提交）----
  function ensureJournal(ctx) {
    if (!ctx.tableExists(JOURNAL_TABLE)) {
      ctx.createTable(JOURNAL_TABLE, [
        { name: 'version', type: 'INTEGER', primaryKey: true },
        { name: 'name', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'attempt', type: 'INTEGER', default: 0 },
        { name: 'updated_at', type: 'INTEGER' },
      ]);
    }
  }

  function journalRow(ctx, version) {
    if (!ctx.tableExists(JOURNAL_TABLE)) return null;
    return ctx.findOne(JOURNAL_TABLE, (r) => r.version === version) ?? null;
  }

  function journalPut(ctx, version, patch) {
    // 读-合并-写：保留既有行字段（尤其 attempt 计数），本次 patch 显式覆盖。
    const existing = journalRow(ctx, version) ?? {};
    ctx.upsert(
      JOURNAL_TABLE,
      {
        name: '',
        status: 'pending',
        attempt: 0,
        updated_at: now(),
        ...existing,
        ...patch,
        version,
      },
      'version',
    );
  }

  /**
   * 扫描当前库，产出有序执行计划（不做任何写操作）。
   *
   * 版本号（PRAGMA user_version，与迁移同事务提交）是主闸门：
   *  - v ≤ current 且迁移未声明指纹：视为已应用，跳过；
   *  - v ≤ current 但声明了 verify/expect：复验目标状态，不过则按
   *    「事务外半成品」分类到 repair-forward（旧版坏库的主路径）；
   *  - v > current：待应用。若指纹已满足（对象由外部建好）-> adopt 只补版本；
   *    否则按残留/journal 分类为 apply / redo-in-tx / repair-forward。
   */
  function buildPlan(target = maxVersion()) {
    const probe = createProbe(driver);
    const fromVersion = driver.getUserVersion();
    const steps = [];
    const pushRecovery = (m, check, trace, j, action) => {
      steps.push({
        version: m.version,
        name: m.name,
        migration: m,
        action,
        trace,
        journalStatus: j?.status ?? null,
        verifyError: check.error ? String(check.error.message ?? check.error) : null,
      });
    };

    for (const m of sorted()) {
      if (m.version > target) break;
      const declared = hasVerification(m);
      const check = verifyMigration(m, probe);
      const j = journalRow(driver, m.version);
      const trace = migrationTrace(m, probe);

      if (m.version <= fromVersion) {
        if (!declared) continue; // 无指纹迁移：版本号即权威
        if (check.ok) continue; // 指纹复验通过
        const action = classifyStep({
          verifyOk: false, trace, journalStatus: j?.status ?? null,
          userVersion: fromVersion, version: m.version,
        });
        pushRecovery(m, check, trace, j, action);
        continue;
      }

      // m.version > fromVersion：尚未提交到该版本
      if (declared && check.ok) {
        steps.push({ version: m.version, name: m.name, migration: m, action: 'adopt' });
        continue;
      }
      const action = classifyStep({
        verifyOk: false, trace, journalStatus: j?.status ?? null,
        userVersion: fromVersion, version: m.version,
      });
      pushRecovery(m, check, trace, j, action);
    }
    return { fromVersion, target, steps };
  }

  function executeStep(step, index, total) {
    const m = step.migration;
    const report = (pct, message) =>
      emit({ type: 'progress', version: m.version, pct: Math.max(0, Math.min(1, Number(pct) || 0)), message });

    emit({ type: 'start', version: m.version, name: m.name, action: step.action, index, total });

    // 意图标记写在事务外（autocommit）：即使进程在事务开始前被杀，
    // 下次启动也能在 journal 里看到 v 曾被尝试。
    ensureJournal(driver);
    const prev = journalRow(driver, m.version);
    journalPut(driver, m.version, {
      name: m.name,
      status: 'attempting',
      attempt: (prev?.attempt ?? 0) + 1,
      updated_at: now(),
    });

    const t0 = now();
    try {
      driver.withTransaction((tx) => {
        if (step.action === 'repair-forward') {
          if (typeof m.repair !== 'function') {
            throw new RecoveryRequiredError({
              version: m.version,
              name: m.name,
              reason: step.verifyError ?? 'verify 未通过且存在残留产物',
            });
          }
          m.repair(tx, report);
        } else if (step.action === 'adopt') {
          // 目标状态已探测+校验通过（对象由外部/既往路径建好），
          // 只补版本号与台账，绝不重跑可能非幂等的 up。
        } else {
          // apply / redo-in-tx 都走标准 up：
          // Case A 回滚后库是干净的 v-1 状态，up 重跑等价于首次执行。
          m.up(tx, report);
        }
        // 版本号与迁移内容、journal 状态在同一事务内原子提交——
        // 这就是题目的「一个事务边界」。
        tx.setUserVersion(m.version);
        journalPut(tx, m.version, { name: m.name, status: 'applied', updated_at: now() });
      });
    } catch (err) {
      emit({ type: 'failed', version: m.version, action: step.action, error: String(err?.message ?? err) });
      if (err instanceof RecoveryRequiredError) throw err;
      throw new MigrationError(
        `迁移 v${m.version}「${m.name}」失败，事务已回滚（版本仍为 ${driver.getUserVersion()}）：${err?.message ?? err}`,
        { cause: err, version: m.version, action: step.action, code: 'MIGRATION_FAILED' },
      );
    }

    // 提交后复验：仅当迁移声明了指纹/verify 时执行；不过则落 verify-failed
    // 并明确失败（下轮启动按 Case B 走 repair）。未声明校验的迁移信任事务。
    if (hasVerification(m)) {
      const after = verifyMigration(m, createProbe(driver));
      if (!after.ok) {
        journalPut(driver, m.version, {
          name: m.name,
          status: 'verify-failed',
          updated_at: now(),
        });
        throw new MigrationError(
          `迁移 v${m.version}「${m.name}」提交后校验未通过：${after.error?.message ?? 'verify=false'}`,
          { code: 'VERIFY_FAILED', version: m.version, action: step.action },
        );
      }
    }

    const elapsedMs = now() - t0;
    emit({ type: 'done', version: m.version, name: m.name, action: step.action, elapsedMs });
    return { version: m.version, name: m.name, action: step.action, elapsedMs };
  }

  /** 执行给定计划（默认重新扫描）。同步函数：生产端应在后台线程/Worker 调用。 */
  function migrate(target) {
    const plan = buildPlan(target);
    return migratePlan(plan);
  }

  function migratePlan(plan) {
    emit({
      type: 'plan',
      fromVersion: plan.fromVersion,
      target: plan.target,
      steps: plan.steps.map((s) => ({ version: s.version, name: s.name, action: s.action })),
    });
    const executed = [];
    plan.steps.forEach((step, i) => {
      executed.push(executeStep(step, i, plan.steps.length));
    });
    return {
      fromVersion: plan.fromVersion,
      toVersion: driver.getUserVersion(),
      executed,
      plan,
    };
  }

  /**
   * 耗时评估 + 前台/后台决策（不执行迁移）。
   * tableStats 形如 { op_record: { rowCount: 4200, avgRowBytes: 312 } }。
   */
  function assess({ target = maxVersion(), tableStats = {}, deviceScale = 1, calibration, budgetMs, margin } = {}) {
    const plan = buildPlan(target);
    const costItems = plan.steps.map((s) => ({
      version: s.version,
      name: s.name,
      cost: s.migration.cost ?? { kind: 'instant_add' },
    }));
    const decision = planExecution(costItems, tableStats, {
      deviceScale, calibration, budgetMs, margin,
    });
    return { plan, decision };
  }

  /** 评估并立即执行（调用方根据 decision.mode 决定在前台还是后台线程调用）。 */
  function run(options = {}) {
    const { plan, decision } = assess(options);
    const result = migratePlan(plan);
    return { decision, result };
  }

  const api = {
    driver,
    register,
    buildPlan,
    migrate,
    migratePlan,
    assess,
    run,
    get migrations() {
      return sorted();
    },
  };
  return api;
}
