
// 录屏：分段、时长上限、降质、隐私遮挡
export function chunk(durationMs, { maxChunkMs = 60000 } = {}) {
  if (!(durationMs > 0)) return [];
  const out = [];
  for (let t = 0; t < durationMs; t += maxChunkMs) {
    out.push({ start: t, end: Math.min(t + maxChunkMs, durationMs) });
  }
  return out;
}

// 上限：超过系统限制要提前停并提示，而不是录到一半被杀
export function checkLimit(elapsed, { maxMs = 600000, warnAt = 0.9 } = {}) {
  const ratio = elapsed / maxMs;
  if (ratio >= 1) return { level: 'stop', ratio };
  if (ratio >= warnAt) return { level: 'warn', ratio, leftMs: maxMs - elapsed };
  return { level: 'ok', ratio };
}

// 降质：分辨率与码率要一起降，只降一个文件反而更大
export function downgrade(profile, { step = 1 } = {}) {
  const levels = [
    { width: 1080, height: 1920, bitrate: 8000000 },
    { width: 720, height: 1280, bitrate: 4000000 },
    { width: 480, height: 854, bitrate: 1500000 },
  ];
  const i = levels.findIndex((l) => l.width === profile.width);
  const next = levels[Math.min(levels.length - 1, Math.max(0, i + step))];
  return { ...next, downgraded: next.width !== profile.width };
}

// 隐私：录制期间弹出的密码框要遮住，不能录进画面
export function shouldMask(area, { sensitive = [] } = {}) {
  return sensitive.some((s) => area.x < s.x + s.width && s.x < area.x + area.width
    && area.y < s.y + s.height && s.y < area.y + area.height);
}

// 生命周期：采集线程的存活必须 <= 前台存活。停止只挂在退出按钮上时，
// 杀进程、切后台都会漏停，合成线程继续读帧缓冲 → 后台采集。
// 所以采集状态由应用状态驱动，不变量是 active 时一定 foreground。
export function createRecorder({ target = 'app' } = {}) {
  let foreground = true;
  let capturing = false;
  const events = [];
  const emit = (e) => { events.push(e); return e; };

  return {
    // 开始只允许在前台，后台启动直接拒绝而不是稍后补停
    start() {
      if (!foreground) return emit({ ok: false, reason: 'not_foreground' });
      if (capturing) return emit({ ok: false, reason: 'already_recording' });
      capturing = true;
      return emit({ ok: true, target });
    },
    stop(reason = 'user') {
      if (!capturing) return emit({ ok: false, reason: 'not_recording' });
      capturing = false;
      return emit({ ok: true, reason });
    },
    // 应用状态变化：前台→后台必须显式停；后台→前台不自动恢复
    onAppState(state) {
      const next = state === 'foreground';
      const was = foreground;
      foreground = next;
      if (was && !next && capturing) {
        capturing = false;
        return emit({ ok: true, reason: 'background', auto: true });
      }
      return emit({ ok: true, reason: 'state', auto: false });
    },
    // 杀进程前的回调也要走同一出口，系统兜底不算
    onTerminate() {
      const was = capturing;
      capturing = false;
      foreground = false;
      return emit({ ok: true, reason: was ? 'terminate' : 'idle', auto: was });
    },
    get state() { return { foreground, capturing }; },
    get history() { return [...events]; },
  };
}

// 采集范围：应用内采集只录自己的窗口；系统不支持时退回全屏，
// 退回会录进通知栏和别的应用弹窗，所以必须在开始前告知一次。
// 单应用采集从 Android 14（API 34）起才由系统提供。
export const MIN_APP_SCOPE_SDK = 34;

export function captureScope({ sdk, target = 'app' } = {}) {
  if (target === 'screen') return { scope: 'screen', sdk, fallback: false, notice: false };
  if (sdk >= MIN_APP_SCOPE_SDK) return { scope: 'app', sdk, fallback: false, notice: false };
  return {
    scope: 'screen',
    sdk,
    fallback: true,
    notice: true,
    message: '当前系统不支持只录本应用画面，将录制整个屏幕（可能包含通知栏和其他应用弹窗）',
  };
}

// 告知只弹一次：记住已确认的系统版本，升级到支持应用内采集后不再弹
export function shouldNotify(state, scope) {
  if (!scope.notice) return false;
  return state?.notifiedScopeSdk !== scope.sdk;
}
export function markNotified(state, scope) {
  return { ...state, notifiedScopeSdk: scope.sdk };
}

// 存储位置：录像放应用私有目录，卸载应用即随之删除；导出时才复制到公共目录。
// 公共目录里卸载后仍残留，会让用户以为删了应用录像也没了。
export function storagePath(fileName, { privateDir = 'files/recordings', publicDir = null } = {}) {
  if (publicDir) return { path: `${publicDir}/${fileName}`, private: false, survivesUninstall: true };
  return { path: `${privateDir}/${fileName}`, private: true, survivesUninstall: false };
}

// 导出：从私有目录复制到公共目录，只复制不移动，原文件保留供清理策略处理
export function exportTo(recording, { publicDir, copy = true } = {}) {
  if (!publicDir) {
    return { from: recording.path, to: null, copy, removeSource: false, ok: false, reason: 'no_public_dir' };
  }
  return {
    from: recording.path,
    to: `${publicDir}/${recording.name}`,
    copy,
    removeSource: false,
    ok: true,
    reason: null,
  };
}

// 清理：策略由保留时长定，过期先删；再按总大小上限删最旧的。
// 导出过的副本在公共目录，不受这里影响。
export function planCleanup(files, { now, retainMs = 7 * 86400000, maxBytes = Infinity } = {}) {
  const sorted = [...files].sort((a, b) => a.createdAt - b.createdAt);
  const remove = [];
  let kept = 0;
  const survivors = [];
  for (const f of sorted) {
    if (now - f.createdAt > retainMs) { remove.push({ name: f.name, reason: 'expired' }); continue; }
    kept += f.size;
    survivors.push(f);
  }
  while (kept > maxBytes && survivors.length) {
    const f = survivors.shift();
    kept -= f.size;
    remove.push({ name: f.name, reason: 'over_size' });
  }
  return { remove, keptBytes: kept, kept: survivors.map((f) => f.name) };
}

// 取舍：保留时长越短越合规，但可回溯的录像越少；函数把取舍显式化
export function retentionTradeoff(retainMs) {
  if (retainMs <= 0) return { level: 'strict', keepsHistory: false, note: '不保留任何录像，合规但功能受限' };
  if (retainMs <= 86400000) return { level: 'short', keepsHistory: true, note: '只保留一天' };
  if (retainMs <= 7 * 86400000) return { level: 'balanced', keepsHistory: true, note: '保留一周' };
  return { level: 'long', keepsHistory: true, note: '保留时间长，占用更多空间' };
}
