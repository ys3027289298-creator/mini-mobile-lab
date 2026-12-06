
// 音频：焦点抢占、混音策略、中断恢复
//
// 焦点类型对应 Android AudioFocus 的四种申请：
//   gain                 独占长焦点（AUDIOFOCUS_GAIN），持有期间别人必须停止；
//   transient            短暂焦点且允许对方压低（AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK），
//                        导航这类短提示用它，音乐只压低音量、不停止；
//   transient_exclusive  短暂独占（AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE），对方暂停；
//   mix                  不申请焦点，直接混音，自由但提示可能被音乐盖住。

export function requestFocus(current, want, { mixable = false } = {}) {
  if (!current) return { granted: true, duck: null };
  if (current === want) return { granted: true, duck: null };
  if (mixable) return { granted: true, duck: null, mixed: true };
  // 短音可以压低别人的音量，长音通常要直接抢
  if (want === 'transient') return { granted: true, duck: current };
  return { granted: false, reason: 'busy', holder: current };
}

// 恢复：被抢占的一方要记住位置，回来时继续而不是从头
export function resume(state) {
  if (!state.wasPlaying) return { play: false, reason: 'was_not_playing' };
  return { play: true, position: state.position ?? 0 };
}

// 中断：来电之类的系统中断必须先暂停，不能只降低音量
export function onInterrupt(kind) {
  if (kind === 'pause') return { action: 'pause', resume: true };
  if (kind === 'duck') return { action: 'duck', resume: false };
  return { action: 'none' };
}

// 音量：系统音量与应用音量是相乘关系，不是相加
export function effective(system, app) {
  return Math.max(0, Math.min(1, system)) * Math.max(0, Math.min(1, app));
}

// ---------------------------------------------------------------------------
// 焦点策略常量
// ---------------------------------------------------------------------------

export const FOCUS_KIND = Object.freeze({
  GAIN: 'gain', // 独占：别人完全停止
  TRANSIENT: 'transient', // 短暂独占 + 允许压低：别人压低（导航提示用这个）
  TRANSIENT_EXCLUSIVE: 'transient_exclusive', // 短暂独占、不允许压低：别人暂停
  MIX: 'mix', // 不申请焦点，直接混音
});

// 焦点申请类型 -> 被占用一方的反应
export function incumbentReaction(focusKind) {
  switch (focusKind) {
    case FOCUS_KIND.GAIN:
    case FOCUS_KIND.TRANSIENT_EXCLUSIVE:
      return 'stop';
    case FOCUS_KIND.TRANSIENT:
      return 'duck';
    case FOCUS_KIND.MIX:
      return 'mix';
    default:
      return 'none';
  }
}

// 导航提示是短播报，固定走“短暂独占 + 允许压低”。
// 反例：所有提示都申请 gain 独占，用户的音乐会被一次次完全停掉。
export const NAV_PROMPT_FOCUS = FOCUS_KIND.TRANSIENT;

// 压低后的音乐音量（相对原音量的比例），可按场景覆盖。
export const DEFAULT_DUCK_LEVEL = 0.2;

// 人耳能察觉音量回弹的偏差约为 200ms：释放时机偏早会让音乐提前弹回来，
// 偏晚则一直压着。无播完回调时，兜底计时要在预估时长之外再留调度余量。
export const AUDIBLE_TIMING_TOLERANCE_MS = 200;
export const RELEASE_MARGIN_MS = AUDIBLE_TIMING_TOLERANCE_MS;

// 无回调且拿不到更准的预估时长时使用的兜底提示时长（毫秒）。
export const DEFAULT_PROMPT_DURATION_MS = 3000;

// 焦点这一段还需要占用多久：
//   剩余占用 = 提示时长 + 调度余量 - 已播放进度
// 在提示开始那一刻已播放进度为 0，计时总长度就是 duration + margin；
// 拿到进度后用同一个式子重算剩余时间，保证释放点始终锚定“播完之后”。
export function remainingHoldMs({ durationMs, marginMs = RELEASE_MARGIN_MS, playedMs = 0 } = {}) {
  const toNonNeg = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, n) : fallback;
  };
  const duration = toNonNeg(durationMs, 0);
  // null 或无法解析的余量回落到默认调度余量；显式传 0 表示不留余量，照常尊重。
  const margin = marginMs === null ? RELEASE_MARGIN_MS : toNonNeg(marginMs, RELEASE_MARGIN_MS);
  const played = toNonNeg(playedMs, 0);
  return Math.max(0, duration + margin - played);
}

// ---------------------------------------------------------------------------
// 音频设备类型与“是否私密”判定
// ---------------------------------------------------------------------------

export const DEVICE_KIND = Object.freeze({
  WIRED_HEADPHONE: 'wired_headphone',
  WIRED_EARPHONE: 'wired_earphone',
  BLUETOOTH_HEADSET: 'bluetooth_headset',
  BLUETOOTH_EARBUDS: 'bluetooth_earbuds',
  BLUETOOTH_SPEAKER: 'bluetooth_speaker',
  SPEAKER: 'speaker',
  BUILTIN_SPEAKER: 'builtin_speaker',
  SPEAKERPHONE: 'speakerphone',
  CAR_AUDIO: 'car_audio',
  UNKNOWN: 'unknown',
});

// 私密设备：声音只进用户个人的耳朵，拔出后系统会把路由切到扬声器，
// 继续播放就会突然外放，所以要暂停。
const PRIVATE_DEVICE_KINDS = new Set([
  DEVICE_KIND.WIRED_HEADPHONE,
  DEVICE_KIND.WIRED_EARPHONE,
  DEVICE_KIND.BLUETOOTH_HEADSET,
  DEVICE_KIND.BLUETOOTH_EARBUDS,
]);

// 共享设备：本来就是外放场景（蓝牙音箱、车载、扬声器），断开后切回手机
// 扬声器继续播放符合用户预期，不需要暂停。
const SHARED_DEVICE_KINDS = new Set([
  DEVICE_KIND.BLUETOOTH_SPEAKER,
  DEVICE_KIND.SPEAKER,
  DEVICE_KIND.BUILTIN_SPEAKER,
  DEVICE_KIND.SPEAKERPHONE,
  DEVICE_KIND.CAR_AUDIO,
]);

const DEVICE_ALIASES = new Map([
  ['headphone', DEVICE_KIND.WIRED_HEADPHONE],
  ['headphones', DEVICE_KIND.WIRED_HEADPHONE],
  ['wired_headset', DEVICE_KIND.WIRED_HEADPHONE],
  ['earphone', DEVICE_KIND.WIRED_EARPHONE],
  ['earphones', DEVICE_KIND.WIRED_EARPHONE],
  ['bluetooth_headphone', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['bluetooth_headphones', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['bt_headset', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['headset', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['earbuds', DEVICE_KIND.BLUETOOTH_EARBUDS],
  ['bluetooth_earbuds', DEVICE_KIND.BLUETOOTH_EARBUDS],
  ['bt_earbuds', DEVICE_KIND.BLUETOOTH_EARBUDS],
  ['bluetooth_speaker', DEVICE_KIND.BLUETOOTH_SPEAKER],
  ['bt_speaker', DEVICE_KIND.BLUETOOTH_SPEAKER],
  ['speaker', DEVICE_KIND.SPEAKER],
  ['builtin_speaker', DEVICE_KIND.BUILTIN_SPEAKER],
  ['phone_speaker', DEVICE_KIND.BUILTIN_SPEAKER],
  ['speakerphone', DEVICE_KIND.SPEAKERPHONE],
  ['car', DEVICE_KIND.CAR_AUDIO],
  ['car_audio', DEVICE_KIND.CAR_AUDIO],
  ['bluetooth_car', DEVICE_KIND.CAR_AUDIO],
  // 反馈与日志里常见的中文设备名
  ['耳机', DEVICE_KIND.WIRED_HEADPHONE],
  ['有线耳机', DEVICE_KIND.WIRED_EARPHONE],
  ['有线头戴耳机', DEVICE_KIND.WIRED_HEADPHONE],
  ['蓝牙耳机', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['蓝牙头戴耳机', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['蓝牙耳麦', DEVICE_KIND.BLUETOOTH_HEADSET],
  ['真无线耳机', DEVICE_KIND.BLUETOOTH_EARBUDS],
  ['蓝牙音箱', DEVICE_KIND.BLUETOOTH_SPEAKER],
  ['音箱', DEVICE_KIND.SPEAKER],
  ['扬声器', DEVICE_KIND.BUILTIN_SPEAKER],
  ['车载蓝牙', DEVICE_KIND.CAR_AUDIO],
]);

// 归一化设备描述：接受字符串类型，或 { kind, private } 对象。
// 显式传入的 private 标志优先级最高（宿主最清楚路由的私密性）。
export function classifyDevice(device) {
  if (device == null) return { kind: DEVICE_KIND.UNKNOWN, private: false, known: false };
  if (typeof device === 'string') {
    const key = device.trim().toLowerCase();
    const kind = DEVICE_ALIASES.get(key) ?? (Object.values(DEVICE_KIND).includes(key) ? key : DEVICE_KIND.UNKNOWN);
    return { kind, private: PRIVATE_DEVICE_KINDS.has(kind), known: kind !== DEVICE_KIND.UNKNOWN };
  }
  const rawKind = String(device.kind ?? device.type ?? DEVICE_KIND.UNKNOWN).trim().toLowerCase();
  const kind = DEVICE_ALIASES.get(rawKind) ?? (Object.values(DEVICE_KIND).includes(rawKind) ? rawKind : DEVICE_KIND.UNKNOWN);
  const isPrivate = typeof device.private === 'boolean'
    ? device.private
    : PRIVATE_DEVICE_KINDS.has(kind);
  return { kind, private: isPrivate, known: kind !== DEVICE_KIND.UNKNOWN || typeof device.private === 'boolean' };
}

export function isPrivateDevice(device) {
  return classifyDevice(device).private;
}

// 设备拔出/断开后路由切回扬声器时的处置：
// 私密设备（耳机）拔出 -> 暂停，避免突然外放；
// 共享设备（蓝牙音箱）断开 -> 可以继续。
export function decideRouteLoss(device) {
  const info = classifyDevice(device);
  if (info.private) {
    return { action: 'pause', reason: 'private_device_unplugged', ...info };
  }
  return { action: 'continue', reason: 'shared_device_disconnected', ...info };
}

// ---------------------------------------------------------------------------
// 三种做法的对照：独占申请 / 焦点协调（短暂压低）/ 直接混音
// 同一串提示跑三遍，统计音乐被停、被压低并恢复的次数。
// ---------------------------------------------------------------------------

export const FOCUS_STRATEGIES = Object.freeze({
  exclusive: {
    id: 'exclusive',
    focus: FOCUS_KIND.GAIN,
    coordination: true,
    incumbent: 'stop',
    promptAudible: true,
    tradeoff: '焦点协调、提示清晰，但独占会让音乐每次完全停止',
  },
  transientDuck: {
    id: 'transientDuck',
    focus: FOCUS_KIND.TRANSIENT,
    coordination: true,
    incumbent: 'duck',
    promptAudible: true,
    tradeoff: '焦点协调、提示清晰，音乐只压低；前提是播完必须显式释放焦点',
  },
  mix: {
    id: 'mix',
    focus: FOCUS_KIND.MIX,
    coordination: false,
    incumbent: 'mix',
    promptAudible: 'may_be_masked',
    tradeoff: '无需协调、播放自由，但音乐声大时提示可能听不清',
  },
});

export function compareFocusStrategies(prompts) {
  const list = (prompts ?? []).map((p, i) => (typeof p === 'string' ? { id: p || `prompt-${i + 1}` } : { id: p.id ?? `prompt-${i + 1}`, ...p }));

  const run = (strategyId) => {
    const meta = FOCUS_STRATEGIES[strategyId];
    let music = 'playing'; // playing | ducked | stopped
    let stops = 0;
    let ducks = 0;
    let recovered = 0;
    const rounds = [];
    for (const prompt of list) {
      if (strategyId === 'exclusive') {
        // 独占申请成立：音乐收到完整失去焦点，直接停止。
        music = 'stopped';
        stops += 1;
        rounds.push({ id: prompt.id, request: meta.focus, musicAfterRequest: 'stopped', released: true, musicRestored: false });
      } else if (strategyId === 'transientDuck') {
        // 短暂独占：音乐压低；提示播完释放焦点后恢复。
        music = 'ducked';
        ducks += 1;
        rounds.push({ id: prompt.id, request: meta.focus, musicAfterRequest: 'ducked', released: true, musicRestored: true });
        music = 'playing';
        recovered += 1;
      } else {
        // 直接混音：不申请焦点，音乐始终在播。
        rounds.push({ id: prompt.id, request: meta.focus, musicAfterRequest: 'playing', released: false, musicRestored: true, maskingRisk: true });
      }
    }
    return {
      strategy: strategyId,
      ...meta,
      rounds,
      prompts: list.length,
      stops,
      ducks,
      recovered,
      musicEnd: music,
      // 全部用独占时，每条提示都造成一次停止——这正是用户反馈的现象。
      musicStoppedRepeatedly: strategyId === 'exclusive' && stops > 1,
    };
  };

  return {
    prompts: list.length,
    exclusive: run('exclusive'),
    transientDuck: run('transientDuck'),
    mix: run('mix'),
  };
}

// ---------------------------------------------------------------------------
// 确定性的音频焦点管理器
//
// 所有时间都来自注入的 now（测试/重放走虚拟时钟），管理器本身不碰墙钟、
// 不用随机数，因此同一串操作重放两次得到完全相同的事件轨迹。
// 定时器兜底用 deadline + tick() 驱动；有播完回调时走回调，两条路汇合到
// 幂等的 completePrompt()，保证“播完才释放、且只释放一次”。
// ---------------------------------------------------------------------------

// 在播放器对象上寻找“播完回调”的注册方式，找到就返回注册函数。
// 支持常见形态：onEnded/onComplete 方法、onended 属性、addEventListener、on。
function findEndRegistrar(player) {
  if (!player || typeof player !== 'object') return null;
  if (typeof player.onEnded === 'function') return (cb) => player.onEnded(cb);
  if (typeof player.onComplete === 'function') return (cb) => player.onComplete(cb);
  if (typeof player.on === 'function') return (cb) => { player.on('ended', cb); player.on('complete', cb); };
  if (typeof player.addEventListener === 'function') {
    return (cb) => {
      player.addEventListener('ended', cb);
      player.addEventListener('complete', cb);
    };
  }
  if ('onended' in player) return (cb) => { player.onended = cb; };
  return null;
}

export function createAudioFocusManager(options = {}) {
  const {
    now = () => Date.now(),
    marginMs = RELEASE_MARGIN_MS,
    duckLevel = DEFAULT_DUCK_LEVEL,
    onEvent = null,
  } = options;

  const events = [];
  let seq = 0;
  let promptSeq = 0;

  // 音乐方的逻辑状态。位置保存在应用内：系统中断回调不带播放位置。
  const music = {
    playing: false,
    positionMs: 0,
    volume: 1,
    preDuckVolume: 1,
    ducked: false,
    pausedReason: null,
  };

  let holder = null; // 'music' | 'prompt' | 'call' | null
  let activePrompt = null;
  let callSession = null;
  let routePause = null;

  function emit(type, detail = {}) {
    const event = { seq: ++seq, t: now(), type, ...detail };
    events.push(event);
    if (typeof onEvent === 'function') {
      try { onEvent(event); } catch { /* 监听方异常不能影响音频流程 */ }
    }
    return event;
  }

  function snapshotMusic() {
    return { ...music };
  }

  // ---- 音乐方 -------------------------------------------------------------

  // 音乐开始播放并持有长焦点（独占）。
  function musicStart({ positionMs = 0, volume = 1 } = {}) {
    music.playing = true;
    music.positionMs = Math.max(0, Number(positionMs) || 0);
    music.volume = Math.max(0, Math.min(1, Number(volume) || 0));
    music.preDuckVolume = music.volume;
    music.ducked = false;
    music.pausedReason = null;
    holder = 'music';
    emit('music-start', { positionMs: music.positionMs, volume: music.volume });
    return { ok: true, holder, music: snapshotMusic() };
  }

  // 宿主把播放器当前进度同步进来；中断发生时用它快照位置。
  function reportPosition(positionMs) {
    const pos = Number(positionMs);
    if (Number.isFinite(pos)) music.positionMs = Math.max(0, Math.round(pos));
    return { ok: true, positionMs: music.positionMs };
  }

  function pauseMusic(reason, { positionMs } = {}) {
    const pos = positionMs === undefined ? music.positionMs : Math.max(0, Math.round(Number(positionMs) || 0));
    const wasPlaying = music.playing;
    music.positionMs = pos;
    music.playing = false;
    music.pausedReason = reason;
    emit('music-pause', { reason, positionMs: pos, wasPlaying });
    return { action: 'pause', reason, positionMs: pos, wasPlaying };
  }

  function resumeMusic({ positionMs } = {}) {
    const pos = positionMs === undefined ? music.positionMs : Math.max(0, Math.round(Number(positionMs) || 0));
    music.positionMs = pos;
    music.playing = true;
    music.pausedReason = null;
    if (!music.ducked) music.volume = music.preDuckVolume ?? 1;
    if (holder !== 'prompt') holder = 'music';
    emit('music-resume', { positionMs: pos });
    return { action: 'play', position: pos, positionMs: pos };
  }

  // ---- 导航短提示：申请短暂独占 -> 音乐压低 -------------------------------

  // 播放一条导航提示。spec:
  //   id          可选标识
  //   durationMs  预估时长（无播完回调时用于兜底计时）
  //   marginMs    本次余量覆盖（默认 200ms）
  //   player      播放器对象；带 onEnded/onComplete/addEventListener('ended')
  //               等播完回调时以回调为准，否则走“预估时长 + 余量”计时
  function playNavPrompt(spec = {}) {
    if (activePrompt) completePrompt(activePrompt.id, { source: 'superseded' });

    const id = spec.id ?? `nav-prompt-${++promptSeq}`;
    const durationMs = Math.max(0, Number(spec.durationMs) || DEFAULT_PROMPT_DURATION_MS);
    const margin = Math.max(0, Number(spec.marginMs ?? marginMs) || 0);

    // 焦点申请方式是这版修复的核心：导航提示申请 transient（短暂独占、允许压低），
    // 而不是 gain 独占。requestFocus 是模块内的焦点判定原语。
    const incumbent = music.playing || holder === 'music' ? 'music' : null;
    const decision = requestFocus(incumbent, NAV_PROMPT_FOCUS);

    // 先记录焦点申请（导航提示固定申请 transient 短暂独占），再体现对音乐的压低。
    emit('focus-request', {
      id,
      kind: FOCUS_KIND.TRANSIENT,
      granted: decision.granted,
      duck: decision.duck ?? null,
      mixed: !!decision.mixed,
    });

    if (decision.duck === 'music' && music.playing && !music.ducked) {
      music.preDuckVolume = music.volume;
      music.volume = duckLevel;
      music.ducked = true;
      emit('duck', { target: 'music', from: music.preDuckVolume, to: duckLevel, reason: 'transient-focus' });
    }
    holder = 'prompt';
    emit('prompt-start', { id, durationMs, marginMs: margin, at: now() });

    const prompt = {
      id,
      durationMs,
      marginMs: margin,
      playedMs: 0,
      source: 'timer',
      releaseAt: null,
      ended: false,
      player: spec.player ?? null,
    };
    activePrompt = prompt;

    const registrar = findEndRegistrar(spec.player);
    if (registrar) {
      // 有播完回调：播放完毕的瞬间释放，时机最准。
      prompt.source = 'callback';
      registrar(() => completePrompt(id, { source: 'callback' }));
    } else {
      // 没有回调：按“预估时长 + 余量 - 已播放进度”算出释放时刻。
      prompt.source = 'timer';
      prompt.releaseAt = now() + remainingHoldMs({ durationMs, marginMs: margin, playedMs: 0 });
    }

    return {
      ok: true,
      id,
      completion: prompt.source,
      releaseAt: prompt.releaseAt,
      remainingMs: prompt.releaseAt === null ? null : Math.max(0, prompt.releaseAt - now()),
      // 测试或宿主也可以用句柄显式标记播完（等价于回调到达）。
      session: { id, end: () => completePrompt(id, { source: 'manual' }) },
    };
  }

  // 进度同步：无回调计时模式下，用公式重算剩余占用，锚定释放点。
  function reportPromptProgress(playedMs) {
    if (!activePrompt) return { ok: false, reason: 'no_active_prompt' };
    const played = Math.max(0, Math.round(Number(playedMs) || 0));
    activePrompt.playedMs = played;
    if (activePrompt.source === 'timer') {
      activePrompt.releaseAt = now() + remainingHoldMs({
        durationMs: activePrompt.durationMs,
        marginMs: activePrompt.marginMs,
        playedMs: played,
      });
    }
    return {
      ok: true,
      id: activePrompt.id,
      playedMs: played,
      releaseAt: activePrompt.releaseAt,
      remainingMs: activePrompt.releaseAt === null ? null : Math.max(0, activePrompt.releaseAt - now()),
    };
  }

  // 提示播放完毕：显式释放焦点并恢复音乐音量。幂等，回调与计时可能同时到达。
  function completePrompt(id, options = {}) {
    const prompt = activePrompt;
    if (!prompt) return { ok: false, reason: 'no_active_prompt' };
    if (id && prompt.id !== id) return { ok: false, reason: 'unknown_prompt', activeId: prompt.id };
    if (prompt.ended) return { ok: true, alreadyCompleted: true, id: prompt.id };

    prompt.ended = true;
    const source = options.source ?? prompt.source ?? 'manual';
    if (options.playedMs !== undefined) prompt.playedMs = Math.max(0, Math.round(Number(options.playedMs) || 0));

    emit('prompt-end', {
      id: prompt.id,
      source,
      playedMs: prompt.playedMs,
      durationMs: prompt.durationMs,
    });
    // 关键动作：释放焦点。不释放的话，压低状态会一直挂着，音乐无法恢复。
    emit('focus-release', { holder: 'prompt', id: prompt.id, kind: FOCUS_KIND.TRANSIENT });

    if (music.ducked) {
      music.ducked = false;
      music.volume = music.preDuckVolume ?? 1;
      emit('unduck', { target: 'music', to: music.volume });
    }
    holder = music.playing ? 'music' : null;
    activePrompt = null;
    return { ok: true, id: prompt.id, released: true, restored: true, source };
  }

  // 虚拟时钟驱动：时间走到 releaseAt 后触发兜底释放。返回本次触发的结果。
  function tick() {
    const fired = [];
    const prompt = activePrompt;
    if (prompt && !prompt.ended && prompt.source === 'timer' && prompt.releaseAt !== null && now() >= prompt.releaseAt) {
      fired.push(completePrompt(prompt.id, { source: 'timer' }));
    }
    return { now: now(), fired };
  }

  // ---- 来电：系统级中断，暂停并记住位置 -----------------------------------

  function callIncoming(payload = {}) {
    // 来电优先级最高：若导航提示还在播，先结束并释放它的焦点。
    if (activePrompt) completePrompt(activePrompt.id, { source: 'call-interrupt' });

    // 系统中断回调不带位置，位置由应用自己保存。
    const savedPositionMs = Math.max(0, Math.round(Number(payload.positionMs ?? music.positionMs) || 0));
    const wasPlaying = music.playing;
    callSession = { savedPositionMs, wasPlaying, at: now() };
    emit('call-in', { savedPositionMs, wasPlaying });

    const paused = pauseMusic('call', { positionMs: savedPositionMs });
    holder = 'call';
    // 与 onInterrupt('pause') 的约定一致：要暂停，且结束后可恢复。
    return { action: 'pause', resume: true, reason: 'call', savedPositionMs, wasPlaying, ...paused };
  }

  function callEnded() {
    if (!callSession) return { ok: false, action: 'none', reason: 'no_active_call' };
    const { savedPositionMs, wasPlaying } = callSession;
    callSession = null;
    emit('call-end', { positionMs: savedPositionMs });
    if (!wasPlaying) {
      holder = null;
      // 本来就没在播放，不制造一次从 0 开始的播放。
      return { ok: true, action: 'none', reason: 'was_not_playing', position: savedPositionMs };
    }
    // 从来电时记住的位置继续，而不是从头播放。
    return { ok: true, ...resume({ wasPlaying: true, position: savedPositionMs }), ...resumeMusic({ positionMs: savedPositionMs }) };
  }

  // ---- 蓝牙设备拔出 / 路由切换 --------------------------------------------

  function deviceDisconnected(device, payload = {}) {
    const decision = decideRouteLoss(device);
    emit('route-loss', { device: classifyDevice(device), action: decision.action, private: decision.private, reason: decision.reason });

    if (decision.action !== 'pause') {
      // 蓝牙音箱等共享设备断开：音乐继续，系统切回扬声器即可。
      return { ...decision, ok: true, playing: music.playing, positionMs: music.positionMs };
    }

    // 耳机等私密设备拔出：暂停，位置同样留在应用里，供之后恢复。
    const savedPositionMs = Math.max(0, Math.round(Number(payload.positionMs ?? music.positionMs) || 0));
    routePause = { reason: decision.reason, device: decision.kind, positionMs: savedPositionMs, wasPlaying: music.playing };
    const paused = pauseMusic('device_unplug', { positionMs: savedPositionMs });
    holder = null;
    return { ...decision, ok: true, savedPositionMs, ...paused };
  }

  // 耳机重新接入或用户主动继续时，从拔出时记住的位置恢复。
  function resumeAfterRoute() {
    if (!routePause) return { ok: false, reason: 'no_route_pause' };
    const { positionMs } = routePause;
    routePause = null;
    return { ok: true, ...resumeMusic({ positionMs }) };
  }

  // 宿主接入真实播放器时的便利接线：把播放器的播完回调/进度接到管理器。
  // 这里不直接持有真实播放器，保持核心可在纯逻辑与虚拟时钟下验证。

  return {
    // 状态与轨迹（events 是浅拷贝的纯数据，重放比对用）
    get state() {
      return {
        holder,
        music: snapshotMusic(),
        activePrompt: activePrompt ? { ...activePrompt } : null,
        callSession: callSession ? { ...callSession } : null,
        routePause: routePause ? { ...routePause } : null,
      };
    },
    get events() {
      return events.map((event) => ({ ...event }));
    },
    // 音乐
    musicStart,
    reportPosition,
    pauseMusic,
    resumeMusic,
    // 导航提示
    playNavPrompt,
    playPrompt: playNavPrompt,
    reportPromptProgress,
    completePrompt,
    // 语义别名：提示播完后显式释放焦点（等价于以 manual 来源完成当前提示）。
    releaseFocus: (id, options = {}) => completePrompt(id, { source: 'manual', ...options }),
    tick,
    // 来电
    callIncoming,
    callEnded,
    // 设备路由
    deviceDisconnected,
    resumeAfterRoute,
  };
}
