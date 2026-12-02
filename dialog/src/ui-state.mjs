// 对话框 UI 状态：纯事件归约 + 确定性重放 + 持久化范围裁剪。
//
// 三个关键分界中的两个落在这一层：
// 1. 关闭是同步本地状态迁移（controller 提交 close 事件），网络只是之后的副作用；
// 2. 状态保存有范围：对话框栈/打开标志、勾选草稿等瞬态 UI 状态绝不入库，
//    只有用户显式做出的偏好（如「不再提示」被明确确认）和导航栈可以恢复。
//
// reducer 无时钟、无随机、无 IO：同一串事件重放任意次，状态逐字段相同。

export const UI_STATE_VERSION = 1;

// 持久化范围（状态保存的边界）。
// include：跨进程重建后仍应成立的事实；
// exclude：只服务于当前这次界面会话的瞬态，保存它们正是「关掉又弹回来」的根源。
export const PERSIST_SCOPE = Object.freeze({
  include: ['version', 'savedAt', 'prefs', 'nav'],
  // 下面这些是 ui state 的键，持久化载荷里一律不出现：
  excludeStateKeys: ['seq', 'stack', 'drafts', 'notices', 'reports', 'outbox'],
  // 语义化的排除项，用于文档/校验：
  exclude: [
    'dialogStack（对话框栈）',
    'dialogOpen（对话框是否打开的标志）',
    'dialogDrafts（对话框内勾选框等草稿，如「不再提示」的临时勾选）',
    'notices（失败提示等临时通知）',
    'reports / outbox（上报状态与待发队列）',
  ],
});

export function initialUiState() {
  return {
    version: UI_STATE_VERSION,
    seq: 0, // 已归约事件计数（确定性）
    stack: [], // 打开的对话框，自底向上，栈顶在末尾：[{ id, modal, ...dlg }]
    drafts: {}, // { [dialogId]: { dontAskAgain: false, ... } }，每次打开重置
    prefs: {}, // 显式记住的长期偏好，如 { dontAskAgain: true }
    notices: [], // 用户可见提示（上报失败 toast 等），最多保留 20 条
    reports: {}, // { [reportId]: { reportId, dialogId, outcome, source, status, attempts, at } }
    outbox: [], // 最终发送失败、等待重试的关闭报告记录
  };
}

const MAX_NOTICES = 20;

// 纯归约：接收 (state, event)，返回新 state；非法/过期事件原样返回 state。
export function reduceUi(state, event) {
  if (!event || typeof event.type !== 'string') return state;
  switch (event.type) {
    case 'open': {
      const dlg = event.dlg;
      if (!dlg || typeof dlg.id !== 'string') return state;
      if (state.stack.some((d) => d.id === dlg.id)) return state; // 重复打开幂等忽略
      // 草稿每次打开都从默认值开始：上一次会话里勾选过什么与本次无关，
      // 否则「不再提示」勾选会作为残留被恢复，让用户误以为选择已被记住。
      const draft = { dontAskAgain: false, ...(event.draft ?? {}) };
      return {
        ...state,
        seq: state.seq + 1,
        stack: [...state.stack, { ...dlg }],
        drafts: { ...state.drafts, [dlg.id]: draft },
      };
    }

    case 'toggle-draft': {
      const draft = state.drafts[event.id];
      if (!draft || typeof event.key !== 'string') return state;
      return {
        ...state,
        seq: state.seq + 1,
        drafts: { ...state.drafts, [event.id]: { ...draft, [event.key]: event.value } },
      };
    }

    // 显式持久化偏好：只有业务层在用户确认选择时才派发（例如勾选「不再提示」后点了主按钮）
    case 'remember-pref': {
      if (typeof event.key !== 'string') return state;
      return {
        ...state,
        seq: state.seq + 1,
        prefs: { ...state.prefs, [event.key]: event.value },
      };
    }

    case 'close': {
      const top = state.stack[state.stack.length - 1];
      if (!top) return state;
      if (event.id != null && top.id !== event.id) return state; // 只能关栈顶
      const stack = state.stack.slice(0, -1);
      const drafts = { ...state.drafts };
      delete drafts[top.id]; // 关闭即清掉该对话框的临时草稿
      const reports = event.reportId
        ? {
            ...state.reports,
            [event.reportId]: {
              reportId: event.reportId,
              dialogId: top.id,
              outcome: event.kind ?? 'dismiss',
              source: event.source ?? 'unknown',
              status: 'pending',
              attempts: 0,
              at: event.at ?? null,
            },
          }
        : state.reports;
      return { ...state, seq: state.seq + 1, stack, drafts, reports };
    }

    case 'report-status': {
      const rec = state.reports[event.reportId];
      if (!rec) return state;
      return {
        ...state,
        seq: state.seq + 1,
        reports: {
          ...state.reports,
          [event.reportId]: {
            ...rec,
            status: event.status ?? rec.status,
            attempts: event.attempts ?? rec.attempts,
            ...(event.error != null ? { error: event.error } : {}),
          },
        },
      };
    }

    case 'outbox-add': {
      const rec = event.record;
      if (!rec || !rec.reportId || state.outbox.some((x) => x.reportId === rec.reportId)) return state;
      return { ...state, seq: state.seq + 1, outbox: [...state.outbox, rec] };
    }

    case 'outbox-remove': {
      if (!state.outbox.some((x) => x.reportId === event.reportId)) return state;
      return { ...state, seq: state.seq + 1, outbox: state.outbox.filter((x) => x.reportId !== event.reportId) };
    }

    case 'notice': {
      if (!event.notice) return state;
      const notices = [...state.notices, event.notice].slice(-MAX_NOTICES);
      return { ...state, seq: state.seq + 1, notices };
    }

    // 进程被杀后重建：只拿回允许持久化的切片（prefs），栈与草稿一律为空。
    // nav 快照由 nav 模块自己恢复，这里只透传。
    case 'restore': {
      const payload = event.payload ?? {};
      return { ...initialUiState(), prefs: { ...(payload.prefs ?? {}) } };
    }

    default:
      return state;
  }
}

// 带事件日志的同步 store。dispatch 是唯一状态变更入口，日志即重放脚本。
export function createUiStore(initial = initialUiState()) {
  let state = initial;
  const log = [];
  const listeners = new Set();
  return {
    get state() {
      return state;
    },
    // 事件日志的副本（事件对象本身不可变地留在日志里）
    log() {
      return log.map((e) => ({ ...e }));
    },
    dispatch(event) {
      log.push(event);
      state = reduceUi(state, event);
      for (const fn of listeners) fn(state, event);
      return event;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // JSON 安全的深拷贝快照，用于断言/跨运行比较
    snapshot() {
      return JSON.parse(JSON.stringify(state));
    },
  };
}

// 纯重放：同一串事件从初始状态归约，结果与逐次 dispatch 完全一致
export function replayEvents(events, initial = initialUiState()) {
  let state = initial;
  for (const event of events) state = reduceUi(state, event);
  return state;
}

// ---------------- 持久化载荷（保存范围的唯一出口） ----------------

// 从 UI 状态构造可持久化载荷。即使调用方在对话框还开着时保存（系统 onStop 等），
// 栈和草稿也不会被写进去——这是「保存时机在关闭之后」之外的第二道防线：
// 保存时把瞬态对话框状态排除。
export function buildRestorePayload(state, { navSnapshot = null, savedAt = null } = {}) {
  return {
    version: UI_STATE_VERSION,
    savedAt,
    prefs: { ...(state.prefs ?? {}) },
    nav: navSnapshot ?? null, // 导航栈快照（nav.createNavStack().snapshot()）
    // 刻意不包含 stack / drafts / notices / reports / outbox / seq
  };
}

// 解析并清洗持久化数据：任何来历不明的 dialogOpen/stack 字段都在这里被丢掉。
export function parseRestorePayload(raw) {
  if (raw == null) return { ok: false, reason: 'empty' };
  let payload = raw;
  if (typeof raw === 'string') {
    try {
      payload = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'bad_json' };
    }
  }
  if (typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: 'bad_payload' };
  if (payload.version !== UI_STATE_VERSION) return { ok: false, reason: 'unsupported_version' };

  const prefs = {};
  if (payload.prefs && typeof payload.prefs === 'object' && !Array.isArray(payload.prefs)) {
    for (const [key, value] of Object.entries(payload.prefs)) {
      // 只接受字符串键的普通偏好；不恢复任何 UI 残留键
      if (typeof key === 'string' && !key.startsWith('_')) prefs[key] = value;
    }
  }
  const nav = Array.isArray(payload.nav) ? payload.nav : null;
  return { ok: true, payload: { version: UI_STATE_VERSION, savedAt: payload.savedAt ?? null, prefs, nav } };
}

// 「不再提示」偏好的语义判断：只有显式记住的 pref 能抑制对话框，
// 对话框里勾选框的临时状态不算数。
export function isDontAskAgain(prefs) {
  return prefs?.dontAskAgain === true;
}

export function shouldShowReminder(prefs) {
  return !isDontAskAgain(prefs);
}
