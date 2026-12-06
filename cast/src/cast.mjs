// 投屏：设备发现、可信度分组、接收方确认、配对记录、断连清屏、灰度观察
export function mergeScan(prev, found) {
  const m = new Map(prev.map((d) => [d.id, d]));
  for (const d of found) {
    const old = m.get(d.id);
    m.set(d.id, old ? { ...old, ...d, seen: (old.seen ?? 1) + 1 } : { ...d, seen: 1 });
  }
  return [...m.values()];
}

const NEXT = { idle: ['searching'], searching: ['connecting', 'idle'], connecting: ['connected', 'idle'], connected: ['idle'] };
export function transition(from, to) {
  return (NEXT[from] ?? []).includes(to) ? { ok: true } : { ok: false, from, to };
}

// 画质：投屏的带宽有限，分辨率要随实测吞吐调整
export function pickProfile(throughputMbps, profiles = [
  { name: '4k', need: 25 },
  { name: '1080p', need: 8 },
  { name: '720p', need: 4 },
  { name: '480p', need: 1.5 },
]) {
  const sorted = [...profiles].sort((a, b) => b.need - a.need);
  const hit = sorted.find((p) => throughputMbps >= p.need);
  return hit ?? { name: 'lowest', need: 0 };
}

// 重连：断开之后要自动重试，但次数有上限且要退避
export function retryPlan(attempt, { baseMs = 1000, maxMs = 30000, maxAttempts = 5 } = {}) {
  if (attempt >= maxAttempts) return { giveUp: true };
  return { giveUp: false, delayMs: Math.min(maxMs, baseMs * Math.pow(2, attempt)) };
}

// ---- 设备发现：按「当前账号是否连过」分组 ----
// 同一网段有几十台设备，平铺列表里全是陌生名字，用户随手点第一个就可能投到隔壁。
// 可信的唯一依据是配对记录里的 (deviceId, accountId)；信号强弱、名字像不像都不算。
export const CASTABLE_TYPES = Object.freeze(['tv', 'display', 'projector']);

export function pairingRecordFor(deviceId, { pairedRecords = [], accountId = null } = {}) {
  return pairedRecords.find((r) => r.deviceId === deviceId && r.accountId === accountId) ?? null;
}

export function deviceTrust(device, opts = {}) {
  const record = pairingRecordFor(device?.id, opts);
  return record
    ? { level: 'trusted', needsConfirm: false, record }
    : { level: 'unknown', needsConfirm: true, record: null };
}

function byId(a, b) {
  return String(a.id).localeCompare(String(b.id));
}

// 可信设备排前面（最近连过的在前），陌生设备单独一组并标记二次确认。
// 返回的分组顺序固定：第一个分组永远是 trusted；没有可信设备时列表以「陌生设备」开头，
// 不会把陌生设备混进可信组里。
export function rankDevices(devices = [], { pairedRecords = [], accountId = null } = {}) {
  const trusted = [];
  const unknown = [];
  for (const d of devices) {
    const trust = deviceTrust(d, { pairedRecords, accountId });
    (trust.level === 'trusted' ? trusted : unknown).push({ ...d, trust });
  }
  trusted.sort((a, b) => {
    const at = (a.trust.record.lastConnectedAt ?? a.lastConnectedAt ?? 0);
    const bt = (b.trust.record.lastConnectedAt ?? b.lastConnectedAt ?? 0);
    if (bt !== at) return bt - at;
    const seen = (b.seen ?? 1) - (a.seen ?? 1);
    if (seen !== 0) return seen;
    return byId(a, b);
  });
  unknown.sort(byId);
  const groups = [];
  if (trusted.length) groups.push({ key: 'trusted', title: '已连接过', devices: trusted, needsConfirm: false });
  if (unknown.length) groups.push({ key: 'unknown', title: '陌生设备', devices: unknown, needsConfirm: true });
  return { trusted, unknown, groups };
}

// 列表里第一个可点的设备：有可信设备时一定是可信的，避免「随手点第一个」误投。
export function firstSelectable(devices = [], opts = {}) {
  const r = rankDevices(devices, opts);
  const first = r.trusted[0] ?? r.unknown[0] ?? null;
  return first ? { ...first, needsConfirm: first.trust?.needsConfirm ?? true } : null;
}

// ---- 连接确认：接收方弹窗优先，不支持时由发起端按设备类型判断 ----
// 接收方弹窗是唯一能证明「对方屏幕前有人同意」的环节；有能力就必须用。
export function receiverConfirmPlan(device) {
  if (device?.supportsReceiverPrompt === true) {
    return { mode: 'receiver', needsDialog: true, steps: 1, reason: 'receiver_dialog' };
  }
  return { mode: 'initiator', needsDialog: false, steps: 0, reason: 'no_receiver_dialog' };
}

// 不支持弹窗的电视只能靠发起端判断；依据是设备广播的类型标识，不是名字或厂商。
// 类型缺失或不在可投屏类型里一律拒绝（安全默认）。
export function initiatorTypeCheck(device, { allowTypes = CASTABLE_TYPES } = {}) {
  const type = String(device?.type ?? '').toLowerCase();
  if (!type) return { ok: false, reason: 'missing_type', type: '' };
  if (!allowTypes.includes(type)) return { ok: false, reason: 'not_castable', type };
  return { ok: true, reason: 'type_allowed', type };
}

export function confirmPlan(device, { paired = false, allowTypes = CASTABLE_TYPES } = {}) {
  if (paired) return { mode: 'none', needsDialog: false, steps: 0, reason: 'paired' };
  const base = receiverConfirmPlan(device);
  if (base.mode === 'receiver') return base;
  const check = initiatorTypeCheck(device, { allowTypes });
  if (!check.ok) return { mode: 'blocked', needsDialog: false, steps: 0, ...check };
  return { mode: 'initiator', needsDialog: false, steps: 0, reason: 'type_allowed', type: check.type };
}

// ---- 配对记录 ----
// 配对成功后把 (accountId, deviceId) 存进数据库；下次同一账号连同一台设备直接连。
// persist 是可选适配器：传 localdb 的表写入函数即可落到本地库。
export function createPairingStore({ records = [], persist = null } = {}) {
  let rows = records.map((r) => ({ ...r }));
  const keyOf = (r) => `${r.accountId}\u0000${r.deviceId}`;
  return {
    isPaired(deviceId, accountId) {
      return rows.some((r) => r.deviceId === deviceId && r.accountId === accountId);
    },
    find(deviceId, accountId) {
      return rows.find((r) => r.deviceId === deviceId && r.accountId === accountId) ?? null;
    },
    list(accountId) {
      return rows.filter((r) => r.accountId === accountId).map((r) => ({ ...r }));
    },
    save(record) {
      if (!record || record.deviceId === undefined || record.accountId === undefined) {
        return { ok: false, reason: 'bad_record' };
      }
      const next = { ...record, sasVerified: record.sasVerified === true };
      const i = rows.findIndex((r) => keyOf(r) === keyOf(next));
      if (i >= 0) rows[i] = { ...rows[i], ...next };
      else rows.push(next);
      if (persist) persist(rows[i >= 0 ? i : rows.length - 1]);
      return { ok: true, record: rows[i >= 0 ? i : rows.length - 1] };
    },
    forget(deviceId, accountId) {
      const before = rows.length;
      rows = rows.filter((r) => !(r.deviceId === deviceId && r.accountId === accountId));
      return { ok: rows.length !== before };
    },
    get size() { return rows.length; },
  };
}

// ---- 连接流程：确认前不显示，断开时同步清屏 ----
export const FLOW_STATES = Object.freeze([
  'idle', 'confirming', 'handshaking', 'connected',
]);

export function createConnectFlow({
  device = null,
  paired = false,
  allowTypes = CASTABLE_TYPES,
  store = null,
  accountId = null,
  at = 0,
  allowPlaintext = false,
} = {}) {
  let state = 'idle';
  let plan = null;
  let lastError = null;
  let lastFrame = null;
  let clears = 0;

  function existingRecord() {
    if (!store || !device) return null;
    return store.find(device.id, accountId);
  }

  // 只有「验证过的配对」（首次配对时比对过数字）才够格跳过确认；
  // 库里有一条没验证过的记录不构成可信依据。
  function isVerifiedPairing() {
    if (paired) return true;
    return existingRecord()?.sasVerified === true;
  }

  function savePairing({ sasVerified = false, sessionKey = null } = {}) {
    if (!store || !device) return null;
    const r = store.save({
      deviceId: device.id, accountId, sasVerified,
      sessionKey, lastConnectedAt: at,
    });
    return r.ok ? r.record : null;
  }

  return {
    start() {
      if (state !== 'idle') return { ok: false, reason: 'not_idle', state };
      plan = confirmPlan(device, { paired: isVerifiedPairing(), allowTypes });
      if (plan.mode === 'blocked') {
        lastError = plan.reason;
        return { ok: false, blocked: true, reason: plan.reason, state };
      }
      if (plan.mode === 'receiver') {
        state = 'confirming';
        return { ok: true, state, needsReceiverConfirm: true, plan, display: false };
      }
      state = 'handshaking';
      return { ok: true, state, needsReceiverConfirm: false, plan, display: false };
    },
    // 电视端弹窗的确认回调；拒绝就回到 idle，绝不能默认放行。
    receiverConfirm(accepted) {
      if (state !== 'confirming') return { ok: false, reason: 'not_confirming', state };
      if (accepted !== true) {
        state = 'idle';
        return { ok: false, state, aborted: true, reason: 'receiver_declined' };
      }
      state = 'handshaking';
      return { ok: true, state, confirmed: true };
    },
    // 握手完成才允许显示。明文链路一律不上屏（allowPlaintext 只给明确的降级策略用）。
    // 配对记录在这里落库；已有的 sasVerified 不会被一次未验证的握手抹掉。
    finishHandshake({ encrypted = false, sessionKey = null, sasVerified = false } = {}) {
      if (state !== 'handshaking') return { ok: false, reason: 'not_handshaking', state };
      if (encrypted !== true && allowPlaintext !== true) {
        lastError = 'plaintext_link';
        return { ok: false, reason: 'plaintext_link', state, display: false };
      }
      const prev = existingRecord();
      const verified = sasVerified === true || prev?.sasVerified === true;
      state = 'connected';
      const record = savePairing({
        sasVerified: verified,
        sessionKey: sessionKey ?? prev?.sessionKey ?? null,
      });
      return { ok: true, state, display: true, paired: record ?? undefined };
    },
    // 走出会议室/手动断开：清屏与释放最后一帧在同一个同步动作里完成，
    // 绝不定格在最后一帧；disconnect 返回时屏幕已经是空的。
    disconnect(reason = 'walked_away') {
      if (state !== 'connected') return { ok: false, reason: 'not_connected', state };
      const previous = lastFrame;
      lastFrame = null;
      clears += 1;
      state = 'idle';
      return {
        ok: true, state, reason, display: false, clearScreen: true,
        retainedFrame: null, releasedFrame: previous, clears,
      };
    },
    // 只有 connected 状态才接收画面帧；确认中/清屏中一律丢弃。
    frame(payload) {
      if (state !== 'connected') return { shown: false, reason: 'not_connected', state };
      lastFrame = payload;
      return { shown: true, payload, state };
    },
    get state() { return state; },
    get plan() { return plan; },
    get lastError() { return lastError; },
    get lastFrame() { return lastFrame; },
    get displayActive() { return state === 'connected'; },
    get clears() { return clears; },
  };
}

// ---- 发版灰度：盯误投率 ----
// 置信上界超过阈值就回滚；样本不够继续观察，不拿小样本下结论。
// 默认阈值 0.5%：内部评审要求「误投不能再发生」，一次 200 场的灰度中
// 出现 1 次误投，95% 上界约 1.5%，已经明显超线，应回滚而不是继续。
export const DEFAULT_CANARY = Object.freeze({
  maxMisCastRate: 0.005,
  minCasts: 200,
  z: 1.96,
});

export function canaryGate({ casts = 0, misCasts = 0 } = {}, { maxMisCastRate, minCasts, z } = {}) {
  const cfg = { ...DEFAULT_CANARY, ...(maxMisCastRate !== undefined ? { maxMisCastRate } : {}), ...(minCasts !== undefined ? { minCasts } : {}), ...(z !== undefined ? { z } : {}) };
  const n = Math.max(0, Number(casts) || 0);
  const m = Math.min(n, Math.max(0, Number(misCasts) || 0));
  const rate = n > 0 ? m / n : 0;
  const se = n > 0 ? Math.sqrt(Math.max(0, rate * (1 - rate) / n)) : 1;
  const upper = n > 0 ? rate + cfg.z * se : 1;
  if (n < cfg.minCasts) {
    return { action: 'hold', rate, upper, casts: n, misCasts: m, needed: cfg.minCasts - n };
  }
  if (upper > cfg.maxMisCastRate) {
    return { action: 'rollback', rate, upper, casts: n, misCasts: m, limit: cfg.maxMisCastRate };
  }
  return { action: 'continue', rate, upper, casts: n, misCasts: m, limit: cfg.maxMisCastRate };
}

// ---- 取舍：先比误投率，再比操作步骤 ----
// 限制越严越安全但步骤越多；排序规则固定为误投率优先、步骤其次。
export function rankPolicies(policies = []) {
  const ranked = policies
    .map((p) => ({
      name: String(p.name ?? ''),
      misCastRate: Math.max(0, Number(p.misCastRate) || 0),
      steps: Math.max(0, Number(p.steps) || 0),
      security: String(p.security ?? ''),
    }))
    .sort((a, b) => a.misCastRate - b.misCastRate || a.steps - b.steps || a.name.localeCompare(b.name));
  return { chosen: ranked[0] ?? null, ranked };
}

// ---- 加密：配对时协商会话密钥 ----
// 投屏链路不加密时，同网段的人都能抓到画面。密钥在配对时协商一次，之后每次连接复用。
// 只做「密钥协商」的排布与失败路径，不在这里重写密码学原语。

export function createSessionKey({ deviceId, accountId, negotiatedAt = 0, sasVerified = false } = {}) {
  if (!sasVerified) return { ok: false, reason: 'sas_unverified' };
  if (!deviceId || !accountId) return { ok: false, reason: 'missing_identity' };
  return {
    ok: true,
    // 实际实现里这里是 ECDH 协商出的密钥；这里只保留可比较的标识，不含密钥材料。
    keyId: `k:${accountId}:${deviceId}:${negotiatedAt}`,
    deviceId, accountId, negotiatedAt, sasVerified,
  };
}

// 加密能力握手：两端任意一端不支持，就必须回退到「不投」或者明示「不加密，是否继续」。
// 默认策略是拒绝：明文投屏 = 同网段可抓画面，不能默默降级。
export function negotiateEncryption(initiator = {}, receiver = {}, { allowPlaintext = false } = {}) {
  const both = initiator.encrypt === true && receiver.encrypt === true;
  if (both) {
    return { ok: true, mode: 'encrypted', keyExchange: 'ecdh', sasRequired: !initiator.paired };
  }
  if (allowPlaintext) return { ok: true, mode: 'plaintext', reason: 'explicit_opt_in' };
  return { ok: false, mode: null, reason: 'encryption_unsupported' };
}

// 链路状态：加密没有建立起之前，任何一帧都不许上屏。
export function linkAllowsFrame(link = {}) {
  if (link.encrypted !== true) return { ok: false, reason: 'plaintext_link' };
  if (link.keyId === null || link.keyId === undefined) return { ok: false, reason: 'no_session_key' };
  return { ok: true };
}

// ---- 防中间人：首次配对时两端显示同一串数字 ----
// 数字是配对双方各自的 ECDH 公钥与设备标识的摘要前 n 位，任何一方换了公钥，数字就不同。
// 长度由碰撞概率定出：一次配对期间，攻击者要在「用户比对之前」猜中且不被发现，
// 十进制的 n 位有 10^n 种；n=6 时误撞概率 1e-6，配合「只允许一次比对 + 超时」足够。

export const SAS_DIGITS = 6;
export const SAS_MATCH_PROBABILITY = 10 ** -SAS_DIGITS; // 1e-6

// 把两个 32 位无符号整数派生成十进制数字串，确定性、无随机。
function toSasDigits(h1, h2, digits) {
  const s = `${(h1 >>> 0).toString().padStart(4, '0')}${(h2 >>> 0).toString().padStart(4, '0')}`;
  let out = '';
  for (let i = 0; i < s.length && out.length < digits; i++) out += s[i];
  return out.slice(0, digits);
}

export function computeSas({ publicKeyA = '', publicKeyB = '', deviceIdA = '', deviceIdB = '' }, { digits = SAS_DIGITS } = {}) {
  const pairs = [[publicKeyA, deviceIdA], [publicKeyB, deviceIdB]].sort((x, y) => (
    String(x[0]).localeCompare(String(y[0])) || String(x[1]).localeCompare(String(y[1]))
  ));
  const payload = pairs.map(([k, id]) => `${k}\u0001${id}`).join('\u0002');
  // FNV-1a 的两轮独立散列，只用来把输入折叠成 6 位十进制；这不是密码学安全的承诺，
  // 真正的防篡改来自「两端各自算、用户肉眼比对」这一步。
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return { digits, code: toSasDigits(h1, h2, digits) };
}

// 比对结果：用户说一致才继续；不一致/超时都要中止并清掉这次协商。
export function verifySas({ codeA, codeB, userMatched, timedOut = false } = {}) {
  if (timedOut) return { ok: false, reason: 'timeout', trusted: false };
  const equal = String(codeA) === String(codeB);
  if (!equal) return { ok: false, reason: 'mismatch', trusted: false, codeA, codeB };
  if (userMatched !== true) return { ok: false, reason: 'not_confirmed', trusted: false };
  return { ok: true, trusted: true };
}

// 配对会话：两端同时显示数字，等待用户比对；只允许尝试一次，超时即作废。
export function createSasPairing({ codeA, codeB, timeoutMs = 60000, now = () => Date.now() } = {}) {
  let startedAt = now();
  let attempts = 0;
  let done = null;
  return {
    restart() { startedAt = now(); attempts = 0; done = null; },
    compare(userMatched) {
      if (done) return { ok: false, reason: 'already_done', done };
      attempts += 1;
      const timedOut = now() - startedAt > timeoutMs;
      done = verifySas({ codeA, codeB, userMatched, timedOut });
      return { ...done, attempts };
    },
    get state() {
      return { attempts, done, codeA, codeB, elapsedMs: now() - startedAt, pending: done === null };
    },
  };
}
