
// 新手引导：步骤推进、跳过/完成标记、版本化显示判断、安装类型分流、
// 本地迁移度量、账号状态合并、权限感知的步骤规划。
//
// 状态约定（同一份记录是唯一事实源）：
//   无标记 none -> 进行中 in_progress -> 跳过 skipped（仅本版本自动不再弹，设置可重进）
//                                      -> 完成 completed（写 completedVersion，才算完成）
// 显示判断全部是纯函数：相同 record + 相同上下文重放任意次，结果逐字段一致。

// ---------------------------------------------------------------------------
// 版本号：标记里存的是「完成时的版本」，用版本比较而不是「有没有标记」判断
// ---------------------------------------------------------------------------

export function parseVersion(v) {
  if (v == null) return null;
  const m = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?\s*$/.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +(m[2] ?? 0), patch: +(m[3] ?? 0), pre: m[4] ?? null };
}

// 返回 -1 / 0 / 1；兼容 '1'、'1.0'、'1.2.3' 与预发布后缀
export function compareVersion(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`bad version: ${String(a)} vs ${String(b)}`);
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] > y[k] ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1; // 正式版高于同号预发布
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

// 时间字段兼容 epoch 毫秒与 ISO 字符串；无法解析返回 null
export function toTime(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = typeof v === 'string' ? Date.parse(v) : Number(v);
  return Number.isFinite(t) ? t : null;
}

// ---------------------------------------------------------------------------
// 引导内容：首次安装讲「基础功能」，版本升级只讲「新增的」
// ---------------------------------------------------------------------------

export const GUIDE_BASIC = 'basic';       // 首次安装：基础功能
export const GUIDE_WHATSNEW = 'whatsnew';  // 版本升级：本版本新增

export const BASIC_GUIDE_STEPS = [
  { id: 'welcome', title: '欢迎使用', body: '用一分钟了解这个应用的基础功能。' },
  { id: 'core', title: '核心功能', body: '首页、列表与常用操作都在这里。' },
  { id: 'permissions', title: '必要权限', body: '通知、相机等权限只在对应功能使用时申请。', requires: ['notifications'] },
  { id: 'account', title: '账号与同步', body: '登录后完成标记会同步到账号，换设备不用重看。' },
  { id: 'ready', title: '开始使用', body: '随时可以在设置里重新进入引导。' },
];

export const WHATS_NEW_STEPS = [
  { id: 'wn-intro', title: '本次更新', body: '只介绍这个版本新增的内容。' },
  { id: 'wn-dark', title: '深色模式', body: '新增跟随系统的深色外观。' },
  { id: 'wn-scan', title: '扫码能力', body: '新版本支持扫码，使用相机权限。', requires: ['camera'] },
  { id: 'wn-done', title: '更新完成', body: '新功能已就绪。' },
];

export const GUIDE_CONTENT = {
  [GUIDE_BASIC]: BASIC_GUIDE_STEPS,
  [GUIDE_WHATSNEW]: WHATS_NEW_STEPS,
};

// 取某类引导的步骤副本，避免调用方改写目录常量；requires 可能是字符串或数组
function copyStep(s) {
  const copy = { ...s };
  if (Array.isArray(s.requires)) copy.requires = [...s.requires];
  if (Array.isArray(s.permissions)) copy.permissions = [...s.permissions];
  return copy;
}

export function selectSteps(kind = GUIDE_BASIC, catalog = GUIDE_CONTENT) {
  if (Array.isArray(catalog)) return catalog.map(copyStep);
  const map = catalog ?? GUIDE_CONTENT;
  const steps = map[kind] ?? map[GUIDE_BASIC] ?? BASIC_GUIDE_STEPS;
  return steps.map(copyStep);
}

// ---------------------------------------------------------------------------
// 安装类型：安装时间早于「当前版本发布时间」=> 老版本升级用户；否则 => 首次安装
// ---------------------------------------------------------------------------

export const INSTALL_FRESH = 'fresh';       // 安装时间 >= 版本发布时间：装的就是这个版本
export const INSTALL_UPGRADE = 'upgrade';   // 安装时间 < 版本发布时间：从旧版升级上来
export const INSTALL_UNKNOWN = 'unknown';

export function classifyInstall({ installedAt, releaseAt, installTime, releasedAt } = {}) {
  const installed = toTime(installedAt ?? installTime);
  const released = toTime(releaseAt ?? releasedAt);
  if (installed == null || released == null) return INSTALL_UNKNOWN;
  // 同一天/同一时刻装与发：按首次安装处理（边界用 >=）
  return installed < released ? INSTALL_UPGRADE : INSTALL_FRESH;
}

// 安装类型对应哪一份引导内容；时间信息缺失时按新用户兜底给基础引导
export function variantForInstall(installKind) {
  return installKind === INSTALL_UPGRADE ? GUIDE_WHATSNEW : GUIDE_BASIC;
}

// ---------------------------------------------------------------------------
// 记录与标记：完成标记和跳过标记分开存
// ---------------------------------------------------------------------------

export const RECORD_STATE = {
  NONE: 'none',
  IN_PROGRESS: 'in_progress',
  SKIPPED: 'skipped',
  COMPLETED: 'completed',
};

export function emptyRecord(version = null, now = null) {
  return {
    schema: 2,
    guideKind: null,            // 本次进行中的引导类型，保证重放回到同一份内容
    completedVersion: null,     // 真正看完时写入：完成时的版本
    completedAt: null,
    skippedVersion: null,       // 中途跳过单独标记：跳过发生时的版本
    skippedAt: null,
    skipCount: 0,
    lastIndex: null,            // 中断恢复位置
    startedAt: null,
    updatedAt: now,
    migrated: false,            // 是否由迁移作业补的标记
  };
}

// 宽容地归一化外部记录（本地存储 / 账号 / 迁移结果）；空值返回 null
export function normalizeRecord(input) {
  if (input == null) return null;
  if (typeof input === 'boolean') return input ? { ...emptyRecord(), completedVersion: null, completed: true } : null;
  if (typeof input !== 'object') return null;
  const base = emptyRecord();
  const r = { ...base, ...input };
  // 旧形态布尔完成标记（理论上本版之前不存在，这里兼容迁移数据）
  if ((r.completed === true || r.onboardCompleted === true) && !r.completedVersion) {
    r.completedVersion = r.completedVersion ?? null;
  }
  r.skipCount = Number.isFinite(+r.skipCount) ? +r.skipCount : 0;
  if (r.lastIndex != null && !Number.isFinite(+r.lastIndex)) r.lastIndex = null;
  return r;
}

// 有没有「完成标记」。用户对象可以包一层 onboard，也可以直接传记录
export function hasCompletionMarker(userOrRecord) {
  if (!userOrRecord) return false;
  const rec = userOrRecord.onboard && typeof userOrRecord.onboard === 'object' ? userOrRecord.onboard : userOrRecord;
  if (rec.completedVersion != null && parseVersion(rec.completedVersion)) return true;
  return rec.completed === true || rec.onboardCompleted === true;
}

// 不依赖当前版本的结构状态，供账号合并排序使用
export function markerState(record) {
  const r = normalizeRecord(record);
  if (!r) return RECORD_STATE.NONE;
  if (parseVersion(r.completedVersion) || r.completed === true) return RECORD_STATE.COMPLETED;
  if (parseVersion(r.skippedVersion)) return RECORD_STATE.SKIPPED;
  if ((r.lastIndex != null && +r.lastIndex > 0) || r.startedAt) return RECORD_STATE.IN_PROGRESS;
  return RECORD_STATE.NONE;
}

// 结合当前版本的状态：标记版本不低于当前版本才算「对当前版本已了结」
export function recordStatus(record, currentVersion) {
  const r = normalizeRecord(record);
  if (!r) return RECORD_STATE.NONE;
  // 旧形态布尔完成标记没有版本号，按已完成处理
  if (r.completed === true || r.onboardCompleted === true) return RECORD_STATE.COMPLETED;
  const cur = parseVersion(currentVersion);
  if (parseVersion(r.completedVersion) && (!cur || compareVersion(r.completedVersion, currentVersion) >= 0)) {
    return RECORD_STATE.COMPLETED;
  }
  if (parseVersion(r.skippedVersion) && (!cur || compareVersion(r.skippedVersion, currentVersion) >= 0)) {
    return RECORD_STATE.SKIPPED;
  }
  if ((r.lastIndex != null && +r.lastIndex > 0) || r.startedAt) return RECORD_STATE.IN_PROGRESS;
  return RECORD_STATE.NONE;
}

// 开始一次引导：记录类型与起始位置（不可变更新）
export function markStarted(record, version, { now = Date.now(), index = 0, kind = null } = {}) {
  const r = normalizeRecord(record) ?? emptyRecord(version, now);
  return {
    ...r,
    guideKind: kind ?? r.guideKind,
    startedAt: r.startedAt ?? now,
    lastIndex: Math.max(0, +index || 0),
    updatedAt: now,
  };
}

export function savePosition(record, index, { now = Date.now() } = {}) {
  const r = normalizeRecord(record) ?? emptyRecord();
  return { ...r, lastIndex: Math.max(0, +index || 0), updatedAt: now };
}

// 完成：只有走完全部步骤才调用。写完成版本，清掉活动位置
export function markCompleted(record, version, { now = Date.now() } = {}) {
  const r = normalizeRecord(record) ?? emptyRecord(version, now);
  return {
    ...r,
    completedVersion: version ?? r.completedVersion,
    completedAt: now,
    lastIndex: null,
    updatedAt: now,
  };
}

// 跳过：单独标记，绝不写 completedVersion；已有的完成标记保留（完成优先）
export function markSkipped(record, version, { now = Date.now(), index = null } = {}) {
  const r = normalizeRecord(record) ?? emptyRecord(version, now);
  return {
    ...r,
    skippedVersion: version ?? r.skippedVersion,
    skippedAt: now,
    skipCount: (r.skipCount ?? 0) + 1,
    lastIndex: index ?? r.lastIndex ?? 0,
    updatedAt: now,
  };
}

export const completeRecord = markCompleted;
export const skipRecord = markSkipped;

// ---------------------------------------------------------------------------
// 显示判断（新策略核心）
// ---------------------------------------------------------------------------

// 依据记录与安装上下文选出内容变体
function resolveVariant(r, { currentVersion, installKind }) {
  const cv = parseVersion(r?.completedVersion);
  const sv = parseVersion(r?.skippedVersion);
  const cur = parseVersion(currentVersion);
  const hasGap = (cv && cur && compareVersion(r.completedVersion, currentVersion) < 0)
    || (sv && cur && compareVersion(r.skippedVersion, currentVersion) < 0);
  if (hasGap) return installKind === INSTALL_FRESH ? GUIDE_BASIC : GUIDE_WHATSNEW;
  if (r?.guideKind === GUIDE_BASIC || r?.guideKind === GUIDE_WHATSNEW) return r.guideKind;
  return variantForInstall(installKind);
}

// 统一决策。返回 { show, reason, variant, kind, steps, installKind, missingMarker, recordStatus, resumeIndex }
// options:
//   currentVersion  当前 App 版本（必填语义）
//   installedAt/releaseAt  安装时间 / 当前版本发布时间（epoch 或 ISO）
//   auto=false      设置里手动重新进入，跳过态也允许打开
//   majorOnly=true  旧策略：完成版本与当前同主版本时不重弹（默认 false，新需求按任意版本差分流）
//   steps/catalog   自定义内容目录
export function decideGuide(record, options = {}) {
  const {
    currentVersion,
    installedAt, releaseAt, installTime, releasedAt,
    auto = true,
    majorOnly = false,
    catalog = GUIDE_CONTENT,
  } = options;

  const installKind = classifyInstall({ installedAt: installedAt ?? installTime, releaseAt: releaseAt ?? releasedAt });
  const status = recordStatus(record, currentVersion);
  const missingMarker = !hasCompletionMarker(record);
  const r = normalizeRecord(record);
  const cur = parseVersion(currentVersion);

  const base = { currentVersion: currentVersion ?? null, installKind, missingMarker, recordStatus: status };

  if (!cur) {
    return { ...base, show: false, reason: 'invalid_version', variant: null, kind: null, steps: [], content: [] };
  }

  // 手动重进（设置入口）：不受跳过/自动策略限制，内容仍按版本与安装类型选择
  if (auto === false) {
    const variant = resolveVariant(r, { currentVersion, installKind });
    const steps = selectSteps(variant, catalog);
    const resumeIndex = r?.lastIndex != null ? Math.min(Math.max(0, +r.lastIndex || 0), steps.length - 1) : 0;
    return { ...base, show: true, reason: 'manual_reopen', variant, kind: variant, resumeIndex, steps, content: steps };
  }

  // 1) 完成标记版本不低于当前：已经完成，不再显示
  if (status === RECORD_STATE.COMPLETED) {
    return { ...base, show: false, reason: 'completed', variant: null, kind: null, steps: [], content: [] };
  }

  // 2) 完成版本低于当前：发生版本升级，按安装类型给对应内容
  const cv = parseVersion(r?.completedVersion);
  if (cv && compareVersion(r.completedVersion, currentVersion) < 0) {
    if (majorOnly && cv.major === cur.major) {
      return { ...base, show: false, reason: 'same_major', variant: null, kind: null, steps: [], content: [] };
    }
    const variant = installKind === INSTALL_FRESH ? GUIDE_BASIC : GUIDE_WHATSNEW;
    const steps = selectSteps(variant, catalog);
    return {
      ...base, show: true, reason: 'version_upgrade', variant, kind: variant,
      fromVersion: r.completedVersion, resumeIndex: 0, steps, content: steps,
    };
  }

  // 3) 当前版本的跳过标记：本次启动不自动弹（设置可重进）；同一记录重放结论稳定
  if (status === RECORD_STATE.SKIPPED) {
    return { ...base, show: false, reason: 'skipped', variant: null, kind: null, steps: [], content: [] };
  }

  // 4) 跳过标记属于旧版本：新版本要讲新增
  const sv = parseVersion(r?.skippedVersion);
  if (sv && compareVersion(r.skippedVersion, currentVersion) < 0) {
    const variant = GUIDE_WHATSNEW;
    const steps = selectSteps(variant, catalog);
    return {
      ...base, show: true, reason: 'version_upgrade', variant, kind: variant,
      fromVersion: r.skippedVersion, resumeIndex: 0, steps, content: steps,
    };
  }

  // 5) 中途退出、位置还在：从上次位置恢复，内容沿用开始时的类型
  if (status === RECORD_STATE.IN_PROGRESS) {
    const variant = r?.guideKind === GUIDE_WHATSNEW ? GUIDE_WHATSNEW
      : r?.guideKind === GUIDE_BASIC ? GUIDE_BASIC
      : variantForInstall(installKind);
    const steps = selectSteps(variant, catalog);
    const resumeIndex = Math.min(Math.max(0, +r.lastIndex || 0), steps.length - 1);
    return { ...base, show: true, reason: 'resume', variant, kind: variant, resumeIndex, steps, content: steps };
  }

  // 6) 没有完成标记：标记是本版才有的，老用户本地也没有。
  //    不能直接当成新用户：用安装时间 vs 当前版本发布时间分流。
  const variant = variantForInstall(installKind);
  const reason = installKind === INSTALL_UPGRADE
    ? 'legacy_missing_marker'
    : installKind === INSTALL_FRESH
      ? 'fresh_install'
      : 'first_time';
  const steps = selectSteps(variant, catalog);
  return { ...base, show: true, reason, variant, kind: variant, resumeIndex: 0, steps, content: steps };
}

export const resolveGuideDecision = decideGuide;

// 是否为「新策略调用」：带安装/发布时间、手动入口、自定义内容，或记录里已有独立跳过标记
function isNewStyleCall(record, options) {
  return options.installedAt != null || options.releaseAt != null
    || options.installTime != null || options.releasedAt != null
    || options.auto === false || options.steps != null || options.catalog != null
    || recordHasSkipMarker(record);
}

function recordHasSkipMarker(record) {
  return !!record && typeof record === 'object'
    && (record.skippedVersion != null || record.skippedAt != null || record.skipCount > 0);
}

// 显示判断入口（保留原签名与旧规则默认值）。
// 旧形态调用（只有 completedVersion、不带安装上下文）走原规则，既有自检行为不变；
// 一旦带入新版本需要的上下文或独立跳过标记，就走完整版本化策略。
export function shouldShow(record, options = {}) {
  if (isNewStyleCall(record, options)) {
    return decideGuide(record, { majorOnly: false, ...options });
  }
  const { currentVersion, majorOnly = true } = options;
  if (!record) return { show: true, reason: 'first_time' };
  if (record.completedVersion === currentVersion) return { show: false, reason: 'done' };
  if (majorOnly) {
    const a = String(record.completedVersion ?? '0').split('.')[0];
    const b = String(currentVersion).split('.')[0];
    if (a === b) return { show: false, reason: 'same_major' };
    return { show: true, reason: 'major_upgrade' };
  }
  return { show: true, reason: 'version_changed' };
}

// ---------------------------------------------------------------------------
// 迁移度量：被误判（标记缺失）比例 = 标记缺失数 / 总用户数；超过千分之一说明迁移没做干净
// ---------------------------------------------------------------------------

export const MIGRATION_MISSING_RATE_LIMIT = 0.001; // 千分之一

export function countMissingMarkers(users) {
  return Array.isArray(users) ? users.filter((u) => !hasCompletionMarker(u)).length : 0;
}

// 标记缺失比例（题目公式：标记缺失数 / 总用户数）
export function missingMarkerRate(users) {
  const total = Array.isArray(users) ? users.length : 0;
  if (total === 0) return 0;
  return countMissingMarkers(users) / total;
}

export const misjudgedRate = missingMarkerRate; // 题目表述里的「误判比例」

// 迁移审计：rate 超过 threshold 即迁移不干净（恰好等于阈值不算超过）
export function auditMigration(users, { threshold = MIGRATION_MISSING_RATE_LIMIT } = {}) {
  const total = Array.isArray(users) ? users.length : 0;
  const missing = countMissingMarkers(users);
  const rate = total === 0 ? 0 : missing / total;
  return {
    total,
    missing,
    marked: total - missing,
    rate,
    threshold,
    clean: rate <= threshold,
    overLimit: rate > threshold,
  };
}

export function isMigrationClean(rateOrAudit, threshold = MIGRATION_MISSING_RATE_LIMIT) {
  const rate = typeof rateOrAudit === 'number' ? rateOrAudit : rateOrAudit?.rate ?? 0;
  const limit = typeof rateOrAudit === 'object' && rateOrAudit?.threshold != null ? rateOrAudit.threshold : threshold;
  return rate <= limit;
}

// 迁移补标记：只给「当前版本发布之前安装」的老用户补完成标记，
// 完成版本取迁移数据里的旧版本（lastVersion/previousVersion/appVersion），
// 使版本比较仍然落在「版本升级 -> 只看新增」；发布后安装且无标记的是真新用户，保持缺失。
export function migrateLegacyUsers(users, options = {}) {
  const {
    currentVersion = null,
    releaseAt = null,
    now = null,
    legacyVersion = '0.0.0',
  } = options;
  const released = toTime(releaseAt);
  const list = Array.isArray(users) ? users : [];
  let backfilled = 0;

  const migratedUsers = list.map((user) => {
    if (!user || typeof user !== 'object') return user;
    if (hasCompletionMarker(user)) return user;

    const installed = toTime(user.installedAt ?? user.installTime);
    // 没有发布时间或安装时间时，按老用户处理（迁移作业通常带着完整数据）
    const isLegacy = released == null || installed == null ? true : installed < released;
    if (!isLegacy) return user; // 真·首次安装用户，不伪造完成标记

    const previousVersion = user.lastVersion ?? user.previousVersion ?? user.appVersion ?? legacyVersion;
    const existing = user.onboard && typeof user.onboard === 'object' ? user.onboard : {};
    const marker = {
      ...emptyRecord(previousVersion, now),
      ...existing,
      // 迁移补的是「旧版本完成标记」，版本差留给显示判断走升级内容
      completedVersion: existing.completedVersion ?? previousVersion,
      completedAt: existing.completedAt ?? user.lastOnboardAt ?? now,
      migrated: true,
      migratedAt: now,
      migrationReason: 'legacy_missing_marker',
      updatedAt: now,
    };
    backfilled += 1;
    return { ...user, onboard: marker };
  });

  const audit = auditMigration(migratedUsers, options);
  return { users: migratedUsers, backfilled, audit, currentVersion };
}

export const migrateUsers = migrateLegacyUsers;
export const backfillMissingMarkers = migrateLegacyUsers;

// ---------------------------------------------------------------------------
// 多端同步：未登录存本地；登录后与账号合并，规则「取更靠后的状态」= 已完成优先
// ---------------------------------------------------------------------------

const MERGE_RANK = {
  [RECORD_STATE.NONE]: 0,
  [RECORD_STATE.IN_PROGRESS]: 1,
  [RECORD_STATE.SKIPPED]: 2,
  [RECORD_STATE.COMPLETED]: 3,
};

function eventTime(r) {
  return toTime(r?.completedAt) ?? toTime(r?.skippedAt) ?? toTime(r?.updatedAt) ?? 0;
}

function higherVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa && pb) return compareVersion(a, b) >= 0 ? a : b;
  return pa ? a : (pb ? b : a ?? b ?? null);
}

// 合并两份记录。状态秩高者胜出（completed > skipped > in_progress > none）；
// 同秩比最近事件时间；版本/位置等字段做并集，不丢信息。
export function mergeRecords(local, remote, { now = null } = {}) {
  const a = normalizeRecord(local);
  const b = normalizeRecord(remote);
  if (!a && !b) return { record: null, winner: 'none', localState: RECORD_STATE.NONE, remoteState: RECORD_STATE.NONE };
  if (!a) return { record: { ...b }, winner: 'remote', localState: RECORD_STATE.NONE, remoteState: markerState(b) };
  if (!b) return { record: { ...a }, winner: 'local', localState: markerState(a), remoteState: RECORD_STATE.NONE };

  const sa = markerState(a);
  const sb = markerState(b);
  const rankA = MERGE_RANK[sa] ?? 0;
  const rankB = MERGE_RANK[sb] ?? 0;
  let winner;
  if (rankA > rankB) winner = 'local';
  else if (rankB > rankA) winner = 'remote';
  else winner = eventTime(a) >= eventTime(b) ? 'local' : 'remote';

  const win = winner === 'remote' ? b : a;
  const lose = winner === 'remote' ? a : b;
  const merged = {
    ...emptyRecord(),
    ...lose,
    ...win,
    // 关键字段显式取更靠后/更高，防止展开顺序造成回退
    completedVersion: higherVersion(a.completedVersion, b.completedVersion),
    completedAt: maxTime(a.completedAt, b.completedAt),
    skippedVersion: higherVersion(a.skippedVersion, b.skippedVersion),
    skippedAt: maxTime(a.skippedAt, b.skippedAt),
    skipCount: Math.max(+a.skipCount || 0, +b.skipCount || 0),
    lastIndex: maxIndex(a.lastIndex, b.lastIndex),
    startedAt: minTime(a.startedAt, b.startedAt),
    guideKind: win.guideKind ?? lose.guideKind ?? null,
    migrated: Boolean(a.migrated || b.migrated),
    updatedAt: now ?? maxTime(a.updatedAt, b.updatedAt) ?? Date.now(),
  };

  return {
    record: merged,
    winner,
    merged: true,
    localState: sa,
    remoteState: sb,
    stateWon: rankA === rankB ? null : (rankA > rankB ? 'local' : 'remote'),
  };
}

function maxTime(a, b) {
  const ta = toTime(a); const tb = toTime(b);
  if (ta == null) return b ?? null;
  if (tb == null) return a ?? null;
  return Math.max(ta, tb);
}
function minTime(a, b) {
  const ta = toTime(a); const tb = toTime(b);
  if (ta == null) return b ?? null;
  if (tb == null) return a ?? null;
  return Math.min(ta, tb);
}
function maxIndex(a, b) {
  const ia = a == null ? -1 : (+a || 0);
  const ib = b == null ? -1 : (+b || 0);
  const m = Math.max(ia, ib);
  return m < 0 ? null : m;
}

// 同步入口：是否登录决定存储位置。未登录只留本地；登录后把本地与账号记录合并到账号
export function syncOnboard({ local = null, account = null, loggedIn = false, now = null } = {}) {
  const localRecord = normalizeRecord(local);
  if (!loggedIn) {
    return { loggedIn: false, mode: 'local', record: localRecord, accountRecord: null, uploaded: false, merge: null };
  }
  const merged = mergeRecords(localRecord, account, { now });
  return {
    loggedIn: true,
    mode: 'account',
    record: merged.record,
    accountRecord: merged.record,
    uploaded: true,
    merge: merged,
  };
}

export const mergeOnboardingState = mergeRecords;
export const syncOnboarding = syncOnboard;

// ---------------------------------------------------------------------------
// 引导与权限：识别步骤依赖的权限是否授予；没给就跳过该步骤，不在引导里卡死
// ---------------------------------------------------------------------------

// 取步骤声明的权限列表，兼容 requires / permission / permissions 与字符串或数组
export function stepRequiredPermissions(step) {
  if (!step || typeof step !== 'object') return [];
  const raw = step.requires ?? step.permission ?? step.permissions ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((p) => String(p).trim()).filter(Boolean);
}

function normalizePermStatus(value) {
  if (value === true) return 'granted';
  if (value === false) return 'denied';
  const s = String(value ?? 'unknown').trim().toLowerCase();
  if (s === 'yes' || s === 'allow' || s === 'allowed') return 'granted';
  if (s === 'no' || s === 'reject' || s === 'rejected') return 'denied';
  if (s === 'ask' || s === 'prompt') return 'unknown';
  return ['granted', 'denied', 'blocked', 'unknown'].includes(s) ? s : 'unknown';
}

// 兼容多种权限状态来源：{ perm: 'granted' } / Map / Set / 布尔 /
// 以及 permission 模块的 createPermission() 实例（带 status(p) 方法）
export function permissionStatusOf(permState, permission) {
  if (permState == null) return 'unknown';
  if (typeof permState.status === 'function') return normalizePermStatus(permState.status(permission));
  if (permState instanceof Map) return normalizePermStatus(permState.get(permission));
  if (permState instanceof Set) return permState.has(permission) ? 'granted' : 'unknown';
  if (typeof permState === 'boolean') return permState ? 'granted' : 'denied';
  if (typeof permState === 'object') {
    if (Object.prototype.hasOwnProperty.call(permState, permission)) return normalizePermStatus(permState[permission]);
    const nested = permState.permissions;
    if (nested && typeof nested === 'object' && Object.prototype.hasOwnProperty.call(nested, permission)) {
      return normalizePermStatus(nested[permission]);
    }
    return 'unknown';
  }
  return 'unknown';
}

// 规划每一步的权限动作：
//   show               无依赖或权限已授予
//   request_permission 依赖权限状态未知，到达时可以发起申请
//   skip_permission    依赖权限被拒绝/永久拒绝，自动跳过该步
export function planGuideSteps(steps, permState = {}) {
  return (Array.isArray(steps) ? steps : []).map((step, index) => {
    const required = stepRequiredPermissions(step);
    const perms = required.map((permission) => ({ permission, status: permissionStatusOf(permState, permission) }));
    const blocked = perms.some((p) => p.status === 'denied' || p.status === 'blocked');
    const needsRequest = perms.some((p) => p.status === 'unknown');
    const action = blocked ? 'skip_permission' : needsRequest ? 'request_permission' : 'show';
    return { index, id: step?.id ?? index, step, required, perms, action, accessible: action !== 'skip_permission' };
  });
}

export const planSteps = planGuideSteps;

// 从 index 之后找第一个不需要跳过的步骤下标；全部被权限挡住时返回 steps.length（即引导结束）
export function nextAccessibleIndex(steps, index, permState = {}) {
  const plan = planGuideSteps(steps, permState);
  for (let i = index + 1; i < plan.length; i += 1) {
    if (plan[i].action !== 'skip_permission') return i;
  }
  return (Array.isArray(steps) ? steps.length : 0);
}

export function isStepAccessible(step, permState = {}) {
  return planGuideSteps([step], permState)[0].accessible;
}

// 把一次权限申请结果合并回状态来源，返回可继续传给规划函数的新状态
export function applyPermissionAnswer(permState, permission, answer) {
  const status = normalizePermStatus(answer);
  if (permState && typeof permState.status === 'function' && typeof permState.request === 'function') {
    permState.request(permission, status === 'granted' ? 'yes' : 'no');
    return permState;
  }
  if (permState instanceof Map) {
    permState.set(permission, status);
    return permState;
  }
  if (permState instanceof Set) {
    if (status === 'granted') permState.add(permission);
    else permState.delete(permission);
    return permState;
  }
  const base = permState && typeof permState === 'object' && !Array.isArray(permState) ? { ...permState } : {};
  base[permission] = status;
  return base;
}

// 旧的申请策略（保留）：被拒过不再弹，问过不再问，首次可以问
export function permPolicy(asked, denied) {
  if (denied) return { ask: false, reason: 'denied_before' };
  if (asked) return { ask: false, reason: 'already_asked' };
  return { ask: true };
}

// ---------------------------------------------------------------------------
// 底层步骤推进（保留原行为）：skip 只是步骤机动作；是否算完成由记录层区分
// ---------------------------------------------------------------------------

export function step(steps, index, action) {
  if (action === 'skip') return { done: true, skipped: true };
  if (action === 'next') {
    if (index + 1 >= steps.length) return { done: true, skipped: false };
    return { index: index + 1, done: false };
  }
  if (action === 'back') return { index: Math.max(0, index - 1), done: false };
  return { index, done: false };
}

// 中断恢复：下次从上次的位置继续，但位置不能超过总步数
export function restore(record, total) {
  const i = record?.lastIndex ?? 0;
  return { index: Math.max(0, Math.min(i, total - 1)) };
}

// ---------------------------------------------------------------------------
// 有状态控制器：把上面的纯函数串成一次完整引导会话，可选本地存储与账号适配器
// ---------------------------------------------------------------------------

export function createOnboard(options = {}) {
  const {
    currentVersion = null,
    now = () => Date.now(),
    storage = null,        // { load(): record|null, save(record): void }
    account = null,        // { load(): record|null, save(record): void }
    loggedIn: initialLoggedIn = false,
    permissions: initialPermissions = null,
    requestPermission = null, // async (perm) => 'granted' | 'denied' | 'blocked'
    catalog = GUIDE_CONTENT,
    initialRecord = null,
  } = options;

  let version = currentVersion;
  let loggedIn = initialLoggedIn;
  let permState = initialPermissions;
  let record = normalizeRecord(initialRecord ?? storage?.load?.() ?? null);
  let session = null;

  function persistLocal() {
    if (storage && typeof storage.save === 'function') storage.save(record);
  }

  function pushAccount() {
    if (!loggedIn || !account || typeof account.save !== 'function') return null;
    const remote = typeof account.load === 'function' ? account.load() : null;
    const synced = syncOnboard({ local: record, account: remote, loggedIn: true, now: now() });
    record = synced.record;
    account.save(record);
    persistLocal();
    return synced;
  }

  function snapshotSession() {
    if (!session) return null;
    return {
      active: true,
      kind: session.kind,
      index: session.index,
      total: session.steps.length,
      step: session.steps[session.index] ?? null,
      permSkipped: [...session.permSkipped],
    };
  }

  // 推进时自动跨过权限被拒的步骤；遇到未知权限且有申请钩子就申请一次
  async function advanceThroughPermissions() {
    while (session && session.index < session.steps.length) {
      const plan = planGuideSteps(session.steps, permState);
      const item = plan[session.index];
      if (!item) break;
      if (item.action === 'skip_permission') {
        for (const p of item.required) if (!session.permSkipped.includes(p)) session.permSkipped.push(p);
        session.index += 1;
        record = savePosition(record, session.index, { now: now() });
        persistLocal();
        continue;
      }
      if (item.action === 'request_permission' && typeof requestPermission === 'function') {
        const perm = item.required.find((p) => permissionStatusOf(permState, p) === 'unknown') ?? item.required[0];
        const answer = await requestPermission(perm);
        permState = applyPermissionAnswer(permState, perm, answer);
        continue; // 用新权限状态重新规划当前步
      }
      break;
    }
    if (session && session.index >= session.steps.length) {
      return api.complete();
    }
    if (session) {
      record = savePosition(record, session.index, { now: now() });
      persistLocal();
    }
    return snapshotSession();
  }

  const api = {
    get record() { return record; },
    get session() { return snapshotSession(); },
    get loggedIn() { return loggedIn; },

    setVersion(v) { version = v; return this; },
    setPermissions(p) { permState = p; return this; },

    // 只做判断，不改状态（重放安全）
    evaluate(ctx = {}) {
      return decideGuide(record, { currentVersion: version, ...ctx });
    },

    // 应用启动入口：该显示就开会话
    launch(ctx = {}) {
      const decision = this.evaluate(ctx);
      if (decision.show) {
        const startIndex = decision.reason === 'resume'
          ? restore(record, decision.steps.length).index
          : (decision.resumeIndex ?? 0);
        this.start(decision.variant ?? GUIDE_BASIC, { index: startIndex });
      }
      return { decision, session: this.session };
    },

    // 从设置里手动重新进入：跳过过、完成过都可以再看
    reopen(kind = null) {
      const decision = this.evaluate({ auto: false });
      const variant = kind ?? decision.variant ?? GUIDE_BASIC;
      return this.start(variant, { index: 0, manual: true });
    },

    start(kind = GUIDE_BASIC, { index = 0, manual = false } = {}) {
      const steps = selectSteps(kind, catalog);
      const idx = Math.max(0, Math.min(+index || 0, steps.length - 1));
      record = markStarted(record, version, { now: now(), index: idx, kind });
      persistLocal();
      session = { kind, steps, index: idx, manual, permSkipped: [] };
      return snapshotSession();
    },

    currentStep() {
      return session?.steps[session.index] ?? null;
    },

    async next() {
      if (!session) throw new Error('onboard: guide session is not active');
      const moved = step(session.steps, session.index, 'next');
      if (moved.done) return this.complete();
      session.index = moved.index;
      return advanceThroughPermissions();
    },

    back() {
      if (!session) throw new Error('onboard: guide session is not active');
      session.index = step(session.steps, session.index, 'back').index;
      record = savePosition(record, session.index, { now: now() });
      persistLocal();
      return snapshotSession();
    },

    // 中途跳过：只写跳过标记
    skip() {
      if (!session) throw new Error('onboard: guide session is not active');
      const atIndex = session.index;
      const kind = session.kind;
      record = markSkipped(record, version, { now: now(), index: atIndex });
      persistLocal();
      session = null;
      pushAccount();
      return { done: true, skipped: true, kind, record: { ...record } };
    },

    // 走完：写完成标记并同步账号
    complete() {
      if (!session) throw new Error('onboard: guide session is not active');
      const kind = session.kind;
      record = markCompleted(record, version, { now: now() });
      persistLocal();
      session = null;
      pushAccount();
      return { done: true, skipped: false, kind, record: { ...record } };
    },

    // 登录：本地记录与账号记录按「已完成优先」合并
    login(accountRecord = null) {
      loggedIn = true;
      const remote = accountRecord ?? (account && typeof account.load === 'function' ? account.load() : null);
      const synced = syncOnboard({ local: record, account: remote, loggedIn: true, now: now() });
      record = synced.record;
      if (account && typeof account.save === 'function') account.save(record);
      persistLocal();
      return synced;
    },

    logout() {
      loggedIn = false;
      return { loggedIn: false, record: { ...record } };
    },

    // 给测试/外部驱动用的权限推进
    advanceThroughPermissions,
  };

  return api;
}

export const createOnboarding = createOnboard;
