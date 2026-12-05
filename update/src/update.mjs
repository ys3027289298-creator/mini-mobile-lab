
// 应用内更新：版本比较、灰度、强制更新、下载校验
export function compareVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// 更新策略：低于最低支持版本必须强制更新，否则只能提示
export function policy({ current, latest, minSupported }) {
  if (compareVersion(current, latest) >= 0) return { action: 'none' };
  if (compareVersion(current, minSupported) < 0) return { action: 'force', to: latest };
  return { action: 'optional', to: latest };
}

// 灰度：按设备分桶，同一设备每次都落在同一组
export function inRollout(deviceId, percent) {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  let h = 0x811c9dc5;
  const s = String(deviceId);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return (h % 100) < percent;
}

// 包校验：大小与摘要都要对，防止下到半截的包
export function verifyPackage({ size, expectedSize, digest, expectedDigest }) {
  const issues = [];
  if (size !== expectedSize) issues.push('size_mismatch');
  if (digest !== expectedDigest) issues.push('digest_mismatch');
  return { ok: issues.length === 0, issues };
}

// ============================================================================
// 更新事故复盘后的机制：公式定首批比例、随机分桶、下载/安装分离 + 标记撤回、
// 强制生效期限、接口双向兼容、发布渠道对照、确定性重放。
// 所有函数都是纯函数或注入时钟的状态机，不直接读 Date.now / Math.random。
// ============================================================================

export const DAY_MS = 24 * 60 * 60 * 1000;

// 三个结论之一：强制生效期限。安全类当天，功能类一周。
export const FEATURE_DEADLINE_DAYS = 7;
export const SECURITY_DEADLINE_DAYS = 1;
export const FEATURE_GRACE_MS = FEATURE_DEADLINE_DAYS * DAY_MS;

// 三个结论之三：接口至少兼容一个旧版本（服务端同时处理当前版与上一版）。
export const CURRENT_API_VERSION = 2;
export const LEGACY_API_COMPAT_VERSIONS = 1;

// 分桶精度：10000 桶，最小可表达 0.01% 的首批比例。
export const ROLLOUT_BUCKETS = 10000;

// FNV-1a：纯整数运算，跨进程、跨机器、跨语言结果一致，适合做稳定分桶。
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// 三个结论之一（分批比例）：首批比例 = 可容忍的故障用户数 / 日活。
// 比例由可接受的影响面反推，不写死；超过 1 夹到 1，参数非法返回 null。
export function firstBatchRatio({ tolerableFailedUsers, dau } = {}) {
  const tolerated = Number(tolerableFailedUsers);
  const active = Number(dau);
  if (!Number.isFinite(tolerated) || !Number.isFinite(active) || active <= 0 || tolerated < 0) {
    return null;
  }
  return Math.min(1, tolerated / active);
}

// 稳定桶：同一 key 永远落在同一桶；非法桶数返回 null。
export function stableBucket(key, { buckets = ROLLOUT_BUCKETS } = {}) {
  if (!Number.isInteger(buckets) || buckets <= 0) return null;
  return fnv1a(String(key)) % buckets;
}

// 按比例命中：ratio ∈ [0,1]。key 带版本盐，同一次发布重放不变，新版本重新洗牌。
// 用 floor(ratio*buckets) 做 cutoff 并加 1e-9 抵消浮点边界误差，桶语义精确。
export function inRatio(userId, ratio, { version = '', buckets = ROLLOUT_BUCKETS } = {}) {
  if (!Number.isFinite(ratio) || ratio <= 0) return false;
  if (ratio >= 1) return true;
  const b = stableBucket(`${version}\u0000${userId ?? ''}`, { buckets });
  if (b === null) return false;
  const cutoff = Math.min(buckets, Math.floor(ratio * buckets + 1e-9));
  return b < cutoff;
}

// 对象参数风格的灰度（percent 为 0-100）。
export function inVersionRollout(userId, { version = '', percent = 0, buckets = ROLLOUT_BUCKETS } = {}) {
  return inRatio(userId, percent / 100, { version, buckets });
}

// 随机分批：按用户 id 稳定哈希选批。分桶键是用户身份而不是设备型号，
// 这样任何机型在每一批里的占比都与总体一致，不会出现「某型号整型号中招」的集中影响。
export function selectRandomBatch(users, ratio, { version = '', buckets = ROLLOUT_BUCKETS } = {}) {
  return (users ?? [])
    .map((u) => (typeof u === 'string' ? { id: u } : u))
    .filter((u) => inRatio(u.id, ratio, { version, buckets }))
    .map((u) => u.id);
}

// 反例方案（被否决，仅作对照）：按设备型号分桶——被选中的型号整型号进入首批，
// 一旦该型号有兼容问题，影响面 = 该型号全部用户，集中且不可控。
export function modelBucketOf(model, { buckets = 100 } = {}) {
  return stableBucket(`model:${String(model ?? 'unknown')}`, { buckets });
}

export function selectModelBatch(users, percent, { buckets = 100 } = {}) {
  const list = (users ?? []).map((u) => (typeof u === 'string' ? { id: u, model: 'unknown' } : u));
  const hitModels = new Set();
  for (const u of list) {
    const model = u.model ?? 'unknown';
    if (modelBucketOf(model, { buckets }) < percent) hitModels.add(model);
  }
  return list
    .filter((u) => hitModels.has(u.model ?? 'unknown'))
    .map((u) => u.id);
}

// 后续放量档位：首批之后逐步放大；档位必须单调递增。
export function defaultStages(firstRatio = 0.01) {
  const first = Math.min(1, Math.max(0, Number(firstRatio) || 0));
  const candidates = [first, 0.05, 0.1, 0.25, 0.5, 1];
  const stages = [...new Set(candidates.filter((r) => r >= first))].sort((a, b) => a - b);
  if (!stages.includes(first)) stages.unshift(first);
  return stages.sort((a, b) => a - b);
}

// 分批控制器：首批比例由 firstBatchRatio 算出后传入；支持放量/暂停/撤回。
// 撤回（abort）对应服务端把版本标记改回去：之后任何人都不再收到这次发布。
// 已经安装并激活的用户撤回不了，只能靠下一个修复版本（见 createStagedUpdate）。
export function createRollout({ version, firstRatio = 0.01, stages } = {}) {
  if (!version) throw new Error('rollout requires version');
  const ratios = Array.isArray(stages) && stages.length > 0 ? stages.slice() : defaultStages(firstRatio);
  let index = 0;
  let status = 'active'; // active | paused | aborted

  return {
    get version() { return version; },
    get status() { return status; },
    get stages() { return ratios.slice(); },
    get ratio() { return status === 'aborted' ? 0 : ratios[index]; },
    get percent() { return this.ratio * 100; },
    // 同一用户在同一版本的同一档位下结果恒定（确定性重放）。
    offers(userId) {
      if (status === 'aborted') return false;
      return inRatio(userId, ratios[index], { version });
    },
    // 放量到下一档；暂停或已撤回时不能放量。
    advance() {
      if (status !== 'active') return null;
      if (index < ratios.length - 1) index += 1;
      return ratios[index];
    },
    // 暂停：停在当前比例，不再扩大影响面（当前批次仍可下发）。
    pause() {
      if (status !== 'active') return false;
      status = 'paused';
      return true;
    },
    resume() {
      if (status !== 'paused') return false;
      status = 'active';
      return true;
    },
    // 撤回：服务端标记改回，未更新用户立即不再收到。
    abort() {
      if (status === 'aborted') return false;
      status = 'aborted';
      index = 0;
      return true;
    },
  };
}

// ---- 服务端版本标记：撤回就是把这个标记改回去 ----

export function createMarker({ version, status = 'released', withdrawn = false, rollbackTo = null, updatedAt = 0 } = {}) {
  return { version: String(version ?? ''), status, withdrawn, rollbackTo, updatedAt };
}

export function publishMarker({ version, at = 0, ...rest } = {}) {
  if (!version) throw new Error('marker requires version');
  return createMarker({ version, status: 'released', withdrawn: false, updatedAt: at, ...rest });
}

// 紧急回滚标记：指向回退版本（通常是上一个可用版本），并置 withdrawn。
// 返回新对象，不修改原标记，便于重放与审计。
export function rollbackMarker(marker, { to = null, at = 0 } = {}) {
  if (!marker) throw new Error('rollbackMarker requires marker');
  const fallback = to ?? marker.rollbackTo ?? null;
  return {
    ...marker,
    version: fallback ?? marker.version,
    status: 'rolled_back',
    withdrawn: true,
    previousVersion: marker.version,
    rollbackTo: fallback,
    updatedAt: at,
  };
}

// 客户端在安装暂存包前核对标记：必须仍是「发布中」且版本与暂存包完全一致。
// 标记已撤回、或已改指向旧版本（版本不匹配），都禁止安装。
export function markerAllowsPackage(marker, version) {
  return Boolean(marker)
    && marker.status === 'released'
    && marker.withdrawn !== true
    && marker.version === String(version);
}

// 强制生效期限：安全修复按「当天」（设备本地日历日 23:59:59.999 截止，
// 避免把「当天」解释成滚动 24 小时）；功能修复按安装就绪时间 + 7 天。
export function activationDeadline(readyAt, severity = 'feature') {
  const t = Number(readyAt);
  if (!Number.isFinite(t)) return null;
  if (severity === 'security') {
    const d = new Date(t);
    d.setHours(23, 59, 59, 999);
    return d.getTime();
  }
  return t + FEATURE_GRACE_MS;
}

// 安装提示决策（纯函数）：新策略下下载完成的当下不弹安装；
// 决策点后移到下次冷启动，且冷启动先过服务端标记这一关。
export function installPromptDecision({ phase = 'downloaded', state = 'staged', marker = null, version = null } = {}) {
  if (phase === 'downloaded') {
    return { prompt: false, install: false, reason: 'deferred_until_next_cold_start' };
  }
  if (phase === 'cold_start') {
    if (state !== 'staged') return { prompt: false, install: false, reason: `state_${state}` };
    if (!markerAllowsPackage(marker, version)) {
      return { prompt: false, install: false, reason: 'server_marker_rolled_back' };
    }
    return { prompt: true, install: true, reason: 'cold_start_install' };
  }
  return { prompt: false, install: false, reason: 'unknown_phase' };
}

// 下载/安装两阶段 + 延迟生效状态机。
// 状态流转：
//   idle → downloading → staged（包已校验暂存，不提示安装）
//   staged --冷启动+标记有效--> installed（执行安装，本次进程仍跑旧版）
//   installed --下次冷启动--> active（新版本生效）
//   staged/installed --标记撤回--> revoked（丢弃暂存包，永不安装）
//   staged/installed --到期且标记仍有效--> active（强制重启生效）
// 已 active 的版本无法远程撤回：事故中已经更新并打开新版的用户只能等修复版本。
export function createStagedUpdate({ version, severity = 'feature', now = () => Date.now() } = {}) {
  if (!version) throw new Error('staged update requires version');
  let state = 'idle';
  let pkg = null;
  let stagedAt = null;
  let installedAt = null;
  let deadline = null;
  let reason = null;
  let lastMarker = null;

  return {
    version,
    severity,
    get state() { return state; },
    get reason() { return reason; },
    get deadline() { return deadline; },
    get stagedAt() { return stagedAt; },
    get installedAt() { return installedAt; },
    // 同步最近一次服务端标记（也可由 onColdStart 携带）。
    setMarker(marker) { lastMarker = marker ?? null; return lastMarker; },

    beginDownload() {
      if (state !== 'idle') return { ok: false, reason: state };
      state = 'downloading';
      return { ok: true };
    },

    // 下载完成：先校验大小与摘要；通过后进入 staged，记录强制期限。
    completeDownload(p, ts = now()) {
      const v = verifyPackage(p);
      if (!v.ok) {
        state = 'idle';
        return { ok: false, issues: v.issues };
      }
      pkg = p;
      stagedAt = ts;
      deadline = activationDeadline(ts, severity);
      state = 'staged';
      // 关键改变：下载完不再立刻提示安装。
      return { ok: true, state, deadline, promptInstall: false };
    },

    // 冷启动：先核对服务端版本标记，再决定丢弃 / 安装 / 激活。
    onColdStart(marker = lastMarker, ts = now()) {
      if (marker !== undefined) lastMarker = marker ?? null;
      if (state === 'staged') {
        if (!markerAllowsPackage(lastMarker, version)) {
          state = 'revoked';
          reason = lastMarker?.withdrawn ? 'server_withdrawn' : 'marker_rolled_back';
          pkg = null;
          return { action: 'discard_staged', installed: false, reason };
        }
        state = 'installed';
        installedAt = ts;
        return { action: 'install_staged', installed: true, version, deadline };
      }
      if (state === 'installed') {
        state = 'active';
        return { action: 'activate', activated: true, version };
      }
      if (state === 'active') return { action: 'noop', activated: true, version };
      if (state === 'revoked') return { action: 'noop', revoked: true, reason };
      return { action: 'noop', state };
    },

    // 服务端撤回推送 / 标记改回：只对已下载未安装的包有效。
    revoke(r = 'server_marker_rollback') {
      if (state !== 'staged' && state !== 'downloading') return { revoked: false, reason: state };
      state = 'revoked';
      reason = r;
      pkg = null;
      return { revoked: true, reason: r };
    },

    // 到期判定：还停在 staged/installed（用户一直不重启）且过了强制期限。
    due(ts = now()) {
      return (state === 'staged' || state === 'installed')
        && deadline !== null
        && ts >= deadline;
    },

    // 到期强制生效：调用方应携带最新服务端标记；若标记已撤回，撤回优先，丢弃包。
    forceActivate(ts = now(), marker = lastMarker) {
      if (state === 'revoked') return { forced: false, reason: 'revoked' };
      if (state === 'active') return { forced: false, reason: 'active' };
      if (state !== 'staged' && state !== 'installed') return { forced: false, reason: state };
      if (!this.due(ts)) return { forced: false, reason: 'not_due', deadline };
      if (marker !== undefined && marker !== null) lastMarker = marker;
      if (!markerAllowsPackage(lastMarker, version)) {
        state = 'revoked';
        reason = 'rolled_back_before_force';
        pkg = null;
        return { forced: false, reason: 'rolled_back', discarded: true };
      }
      state = 'active';
      return { forced: true, version, restart: true };
    },

    info() {
      return {
        version, severity, state, reason,
        stagedAt, installedAt, deadline,
        hasPackage: pkg !== null,
      };
    },
  };
}

// ---- 接口版本兼容：两个方向都要能处理，至少保留一个旧版本 ----

// 服务端当前可处理的请求版本集合：[current-window, ..., current]。
export function supportedApiVersions(serverCurrent = CURRENT_API_VERSION, window = LEGACY_API_COMPAT_VERSIONS) {
  const cur = Number(serverCurrent);
  const w = Number(window);
  if (!Number.isInteger(cur) || cur < 1 || !Number.isInteger(w) || w < 0) return null;
  const out = [];
  for (let v = Math.max(1, cur - w); v <= cur; v++) out.push(v);
  return out;
}

// 版本协商：
// - 同版本：match；
// - 旧客户端 + 新服务端（服务端已更新、用户还没更）：差距在兼容窗口内走兼容层处理旧请求；
//   超出窗口则要求强制更新（呼应 policy 的 force）；
// - 新客户端 + 旧服务端（用户已更新、服务端还没准备好）：服务端按自己的当前版本处理，
//   客户端必须把请求降级到旧版本形态（downcastRequest 剥掉新字段）。
export function apiCompatibility(clientVersion, serverVersion = CURRENT_API_VERSION, { window = LEGACY_API_COMPAT_VERSIONS } = {}) {
  const c = Number(clientVersion);
  const s = Number(serverVersion);
  if (!Number.isInteger(c) || !Number.isInteger(s) || c < 1 || s < 1) {
    return { compatible: false, mode: 'bad_version', negotiated: null };
  }
  if (c === s) return { compatible: true, mode: 'match', negotiated: c };
  if (c < s) {
    if (s - c <= window) {
      return { compatible: true, mode: 'legacy_client_on_new_server', negotiated: c, layer: 'compat' };
    }
    return { compatible: false, mode: 'client_too_old', negotiated: null, minSupported: s - window, action: 'force_update' };
  }
  return { compatible: true, mode: 'new_client_on_old_server', negotiated: s, downgradeClient: true };
}

// 字段引入版本表：v2 才有的字段在发往 v1 服务端时剥除，保证旧服务端不会收到未知字段。
// 未登记字段保守视为 v1 已有（核心契约字段）。
export const API_FIELD_SINCE = {
  userId: 1,
  deviceId: 1,
  version: 1,
  traceId: 2,
  experimentBucket: 2,
  rolloutBucket: 2,
  // v3 接口才引入的字段：新客户端（用户已更新）打到 v2 旧服务端时必须剥除。
  deferredInstall: 3,
};

export function downcastRequest(payload, toVersion, { fieldSince = API_FIELD_SINCE } = {}) {
  const v = Number(toVersion);
  if (!Number.isInteger(v)) return null;
  const out = {};
  for (const [key, value] of Object.entries(payload ?? {})) {
    const since = Number.isInteger(fieldSince[key]) ? fieldSince[key] : 1;
    if (since <= v) out[key] = value;
  }
  return out;
}

// 服务端统一入口：按请求携带的客户端版本协商并返回可处理的请求体。
export function handleApiRequest(req = {}, serverVersion = CURRENT_API_VERSION, opts = {}) {
  const clientVersion = Number(req.apiVersion ?? req.clientVersion ?? serverVersion);
  const compat = apiCompatibility(clientVersion, serverVersion, opts);
  if (!compat.compatible) return { handled: false, ...compat };
  const rawBody = req.payload ?? req.body ?? {};
  const body = clientVersion > serverVersion
    ? downcastRequest(rawBody, compat.negotiated)
    : rawBody;
  return { handled: true, ...compat, apiVersion: compat.negotiated, body };
}

// ---- 两种发布渠道对照：发布时延 × 权限成本，加权排序选一个 ----

// latencyCost / permissionCost 为 1-5 的成本评分（越高越差）；
// latencyHours 是发布到首批可触达的典型时延，permission 列出安装权限成本的具体来源。
export const RELEASE_CHANNELS = [
  {
    name: 'app-store',
    label: '应用商店更新',
    latencyCost: 4,
    permissionCost: 1,
    latencyHours: 24,
    trust: 5,
    permission: ['商店审核与上架时延', '安装由商店接管，应用无需 REQUEST_INSTALL_PACKAGES', '用户信任度高'],
  },
  {
    name: 'in-app',
    label: '应用内自更新',
    latencyCost: 1,
    permissionCost: 4,
    latencyHours: 0.5,
    trust: 3,
    permission: ['CDN + 版本标记分钟级生效，可随机分批与标记撤回', '需 REQUEST_INSTALL_PACKAGES 与未知来源安装授权', 'Android 各厂商 ROM 安装器适配', 'iOS 不允许应用内安装，只能跳转商店'],
  },
];

// 加权成本（越低越好）。紧急止血场景发布时延权重更高（默认 0.6）。
export function channelScore(channel, { latencyWeight = 0.6, permissionWeight = 0.4 } = {}) {
  const wl = Number(latencyWeight) || 0;
  const wp = Number(permissionWeight) || 0;
  const sum = wl + wp || 1;
  const cost = (channel.latencyCost * wl + channel.permissionCost * wp) / sum;
  return {
    name: channel.name,
    label: channel.label,
    cost,
    latencyCost: channel.latencyCost,
    permissionCost: channel.permissionCost,
    latencyHours: channel.latencyHours,
  };
}

// 排序选渠道：成本升序，平分按名字字典序，保证同样输入排序稳定。
export function chooseReleaseChannel(channels = RELEASE_CHANNELS, opts = {}) {
  const ranked = (channels ?? []).map((c) => channelScore(c, opts))
    .sort((a, b) => (a.cost - b.cost) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ranked, pick: ranked.length > 0 ? ranked[0].name : null };
}

// ---- 三个结论的两成误差约束与确定性重放 ----

export const TOLERANCE_RATIO = 0.2;

// 结论值与参照值的相对误差不超过 ratio（默认两成）；参照为 0 时要求精确为 0。
export function withinTolerance(actual, expected, ratio = TOLERANCE_RATIO) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || !Number.isFinite(ratio) || ratio < 0) {
    return false;
  }
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) <= Math.abs(expected) * ratio + Number.EPSILON;
}

// 汇总本轮三个结论的取值（分批比例由运营画像代入公式得到）。
export function updateConclusions({ tolerableFailedUsers, dau } = {}) {
  return {
    batchRatio: firstBatchRatio({ tolerableFailedUsers, dau }),
    featureDeadlineDays: FEATURE_DEADLINE_DAYS,
    securityDeadlineDays: SECURITY_DEADLINE_DAYS,
    apiCompatVersions: LEGACY_API_COMPAT_VERSIONS,
  };
}

// 对同一批用户评估更新状态：纯函数、无随机无时钟，重放结果逐字段一致。
export function evaluateBatch(users, config = {}) {
  const { version = '', ratio = 0 } = config;
  return (users ?? []).map((u) => {
    const id = typeof u === 'string' ? u : u.id;
    const inBatch = inRatio(id, ratio, { version });
    return { id, inBatch, updateState: inBatch ? 'offered' : 'not_offered' };
  });
}

// 同一批用户重放两次，返回两次结果与一致性标记（对应「重放两次给同样的更新状态」）。
export function replayBatch(users, config = {}) {
  const first = evaluateBatch(users, config);
  const second = evaluateBatch(users, config);
  return { first, second, identical: JSON.stringify(first) === JSON.stringify(second) };
}

// 更新生命周期事件累积器：事件自带时间戳，reducer 本身不读时钟、不碰随机，
// 同一事件序列重放两次得到完全相同的状态与步骤。
// 事件：
//   { type:'begin_download' }
//   { type:'download', at, package }
//   { type:'marker', marker }
//   { type:'cold_start', at, marker }
//   { type:'revoke', reason }
//   { type:'due', at }
//   { type:'force', at, marker }
export function reduceUpdateLifecycle(events = [], initial = {}) {
  const session = createStagedUpdate({
    version: initial.version ?? '2.0.0',
    severity: initial.severity ?? 'feature',
    now: () => 0,
  });
  const steps = [];
  for (const e of events ?? []) {
    let out;
    switch (e.type) {
      case 'begin_download':
        out = session.beginDownload();
        break;
      case 'download':
        out = session.completeDownload(
          e.package ?? { size: 1, expectedSize: 1, digest: 'a', expectedDigest: 'a' },
          e.at ?? 0,
        );
        break;
      case 'marker':
        out = session.setMarker(e.marker ?? null);
        break;
      case 'cold_start':
        out = session.onColdStart(e.marker ?? null, e.at ?? 0);
        break;
      case 'revoke':
        out = session.revoke(e.reason);
        break;
      case 'due':
        out = { due: session.due(e.at ?? 0) };
        break;
      case 'force':
        out = session.forceActivate(e.at ?? 0, e.marker ?? null);
        break;
      default:
        out = { skipped: true, type: e.type };
    }
    steps.push({ type: e.type, state: session.state, out });
  }
  return { state: session.state, info: session.info(), steps };
}
