// 对话框控制器：把「本地 UI 状态」与「网络上报 / 平台事件 / 持久化」编排到一起。
//
// 修复的核心（对应线上事故）：
//   旧实现：点取消 → await 发「用户取消」请求 → 等响应 → 才关对话框。
//           弱网时响应不回，界面卡死，只能杀进程。
//   现在：  点取消 → 同步提交 close 事件，对话框立刻消失（T_close = 本地状态更新耗时）
//           → 上报请求在后台 fire-and-forget；失败重试，最终失败进发件箱并提示用户，
//           任何网络结果都不会回压或阻塞关闭。
//
// 返回键的两条入口（页面收到事件 / 系统先关对话框）都走同一个 commitClose，
// 天然幂等：已经关掉的对话框再收到系统回调不会二次关闭、不会重复上报。

import {
  PERCEIVED_FEEDBACK_MS,
  CLOSE_SOURCES,
  CLOSE_KINDS,
  defaultHrNow,
} from './dialog.mjs';
import { createUiStore, initialUiState, parseRestorePayload } from './ui-state.mjs';

export function createDialogController(options = {}) {
  const {
    // 异步上报：(record) => Promise，例如 (rec) => fetch('/api/task/cancel', ...)
    // 绝不能被关闭流程 await；默认空实现（纯本地实验室）。
    report = async () => {},
    now = () => Date.now(),
    hrnow = defaultHrNow, // 本地提交耗时测量时钟（默认高精度）
    feedbackMs = PERCEIVED_FEEDBACK_MS, // 用户可感知延迟阈值 100ms
    reportRetries = 0, // 首次失败后的立即重试次数（之后进发件箱）
    onEvent = null, // 内部事件流（测试/埋点用）
    onToast = null, // 用户可见提示回调：(notice) => void
    persistence = null, // 可选 createUiStatePersistence；每次关闭后自动保存
    autoSave = true,
  } = options;

  const store = createUiStore(initialUiState());
  let reportSeq = 0;
  let noticeSeq = 0;
  // 所有后台上报串成一条链：whenReportsIdle 可等待本轮全部上报落定，
  // 但这条链从不被同步关闭路径等待。
  let reportChain = Promise.resolve();

  function emit(type, payload = {}) {
    const event = { type, at: now(), ...payload };
    try {
      onEvent?.(event);
    } catch {
      // 监听方异常不影响对话框状态
    }
    return event;
  }

  // ---------------- 打开 / 草稿 / 偏好 ----------------

  function open(dlg) {
    if (!dlg || typeof dlg.id !== 'string') return { ok: false, reason: 'bad_dialog' };
    if (store.state.stack.some((d) => d.id === dlg.id)) return { ok: false, reason: 'already_open' };
    store.dispatch({ type: 'open', dlg: { ...dlg } });
    emit('dialog:opened', { id: dlg.id, depth: store.state.stack.length });
    return { ok: true, depth: store.state.stack.length };
  }

  // 对话框内勾选框等临时草稿（如「不再提示」），只活在本次会话
  function toggleDraft(id, key, value) {
    if (!store.state.drafts[id]) return { ok: false, reason: 'not_open' };
    store.dispatch({ type: 'toggle-draft', id, key, value });
    return { ok: true, draft: { ...store.state.drafts[id] } };
  }

  // 显式记住长期偏好：业务层在用户确认选择时调用（不是勾选框变化时）
  function rememberPref(key, value) {
    if (typeof key !== 'string') return { ok: false, reason: 'bad_key' };
    store.dispatch({ type: 'remember-pref', key, value });
    emit('pref:remembered', { key, value });
    return { ok: true, key, value };
  }

  function getPref(key) {
    return store.state.prefs[key] ?? null;
  }

  // ---------------- 唯一的本地关闭提交 ----------------
  // 同步函数：返回时 UI 状态已经是关闭后的状态。网络上报在返回之后才启动。
  function commitClose(id, source, kind) {
    const top = store.state.stack[store.state.stack.length - 1] ?? null;
    if (!top) return { ok: false, reason: 'empty' };
    if (id != null && top.id !== id) return { ok: false, reason: 'not_top', top: top.id };

    const targetId = top.id;
    const reportId = `close-${++reportSeq}`;

    // 计时只包住本地状态更新（一次纯事件归约 + 快照式派发），不含任何网络
    const t0 = hrnow();
    store.dispatch({ type: 'close', id: targetId, source, kind, at: now(), reportId });
    const localMs = hrnow() - t0;

    const result = {
      ok: true,
      closed: targetId,
      depth: store.state.stack.length,
      source,
      kind,
      reportId,
      // 关闭耗时 = 本地状态更新耗时；网络往返不计入
      closeMs: localMs,
      localMs,
      feedbackMs,
      withinBudget: localMs <= feedbackMs,
    };
    emit('dialog:closed', { ...result });

    // 保存时机之一：关闭提交之后立刻持久化。此时栈已空，存的就是「关闭后」状态；
    // 持久化层的白名单范围是第二道防线（即使开着框时被系统保存也不会存栈）。
    if (persistence && autoSave) {
      try {
        persistence.save(store.state, { at: now() });
      } catch (err) {
        emit('persist:failed', { error: String(err?.message ?? err) });
      }
    }

    // 异步上报：fire-and-forget，不 await、不进入返回值
    const record = { reportId, dialogId: targetId, outcome: kind, source, at: now() };
    reportChain = reportChain.then(() => deliverReport(record)).catch(() => {});

    return result;
  }

  // 取消按钮回调：题目中的入口。名字和签名保持「点取消就关」的直觉，
  // 但语义已改为本地优先——不再有任何网络等待。
  function cancel(id) {
    return commitClose(id, CLOSE_SOURCES.CANCEL_BUTTON, CLOSE_KINDS.CANCEL);
  }

  // 主按钮确认后的关闭（确认动作自身的业务提交由调用方另外处理，同样不应阻塞关框）
  function confirm(id) {
    return commitClose(id, CLOSE_SOURCES.CONFIRM_BUTTON, CLOSE_KINDS.OK);
  }

  // 通用关闭（点遮罩 / Esc 等）
  function close(id, opts = {}) {
    return commitClose(id, opts.source ?? CLOSE_SOURCES.MASK, opts.kind ?? CLOSE_KINDS.DISMISS);
  }

  // ---------------- 返回键双路径的汇合点 ----------------

  // 路径 A：返回事件传到了页面，页面注册的拦截器调用这里。
  // 有框先关框（语义 dismiss，区别于取消按钮的 cancel）；无框才交回页面退出。
  function handlePageBack() {
    const top = store.state.stack[store.state.stack.length - 1] ?? null;
    if (top) {
      const result = commitClose(top.id, CLOSE_SOURCES.BACK_PAGE, CLOSE_KINDS.DISMISS);
      return { handled: true, action: 'close_dialog', id: result.closed, result };
    }
    return { handled: false, action: 'navigate_back' };
  }

  // 路径 B：某些系统在对话框弹出时自行消费返回、直接关掉对话框，页面收不到事件。
  // 平台的「对话框已关闭」回调走到这里，把栈同步到与系统一致。
  // 与路径 A 可能竞争（A 先关、B 的迟到回调），必须幂等且不重复上报。
  function notifySystemDismiss(id) {
    const top = store.state.stack[store.state.stack.length - 1] ?? null;
    if (!top) {
      return { ok: true, action: 'already_closed', id: id ?? null, depth: 0 };
    }
    if (id == null || top.id === id) {
      const result = commitClose(top.id, CLOSE_SOURCES.BACK_SYSTEM, CLOSE_KINDS.DISMISS);
      return { ok: true, action: 'system_close_dialog', id: result.closed, result };
    }
    if (store.state.stack.some((d) => d.id === id)) {
      return { ok: false, reason: 'not_top', top: top.id };
    }
    // 该 id 不在栈里：已被另一条路径关掉
    return { ok: true, action: 'already_closed', id, depth: store.state.stack.length };
  }

  // ---------------- 生命周期恢复 ----------------

  // 从持久化载荷恢复（系统内存紧张销毁后台页面后重建）。
  // 载荷已经过白名单清洗：只恢复 prefs，栈/草稿为空，对话框不会复活。
  function restorePayload(rawPayload) {
    const parsed = parseRestorePayload(rawPayload);
    if (!parsed.ok) return parsed;
    store.dispatch({ type: 'restore', payload: parsed.payload });
    emit('lifecycle:restored', { prefs: parsed.payload.prefs, nav: parsed.payload.nav });
    return { ok: true, prefs: parsed.payload.prefs, nav: parsed.payload.nav };
  }

  function restoreFromPersistence() {
    if (!persistence) return { ok: false, reason: 'no_persistence' };
    const loaded = persistence.load(); // { ok, payload } | { ok:false, reason }
    if (!loaded.ok) return loaded;
    return restorePayload(loaded.payload);
  }

  // ---------------- 异步上报与失败处理 ----------------

  async function deliverReport(record) {
    const maxAttempts = 1 + Math.max(0, reportRetries);
    let attempt = 0;
    let lastError = null;
    store.dispatch({ type: 'report-status', reportId: record.reportId, status: 'pending', attempts: 0 });

    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        // 即使注入的 report 同步抛错，async 函数也会把它变成 rejection
        await report({ ...record, attempt });
        store.dispatch({ type: 'report-status', reportId: record.reportId, status: 'sent', attempts: attempt });
        emit('report:sent', { reportId: record.reportId, dialogId: record.dialogId, attempts: attempt });
        return;
      } catch (err) {
        lastError = err;
        store.dispatch({
          type: 'report-status',
          reportId: record.reportId,
          status: 'failed',
          attempts: attempt,
          error: String(err?.message ?? err),
        });
        emit('report:failed', { reportId: record.reportId, attempt, error: String(err?.message ?? err) });
      }
    }

    // 重试耗尽：保留记录到发件箱，给用户明确提示（失败再提示，而不是卡住关闭）
    const queued = {
      ...record,
      attempts: maxAttempts,
      failedAt: now(),
      lastError: String(lastError?.message ?? lastError),
    };
    store.dispatch({ type: 'outbox-add', record: queued });
    const notice = {
      id: `notice-${++noticeSeq}`,
      level: 'warn',
      code: 'cancel_report_failed',
      message: '取消结果暂时没能同步到服务器，已保存在本机，网络恢复后会自动重试。',
      at: now(),
    };
    store.dispatch({ type: 'notice', notice });
    try {
      onToast?.(notice);
    } catch {
      /* 提示回调异常不影响状态 */
    }
    emit('report:queued', { reportId: record.reportId, notice });
  }

  // 网络恢复后冲洗发件箱：按入队顺序发送，队头失败则停止（避免乱序覆盖）
  async function flushOutbox() {
    let sent = 0;
    while (store.state.outbox.length) {
      const rec = store.state.outbox[0];
      try {
        await report({ ...rec, attempt: (rec.attempts ?? 0) + 1, retry: true });
        store.dispatch({ type: 'outbox-remove', reportId: rec.reportId });
        store.dispatch({ type: 'report-status', reportId: rec.reportId, status: 'sent', attempts: rec.attempts ?? 1 });
        sent += 1;
        emit('report:flushed', { reportId: rec.reportId });
      } catch (err) {
        store.dispatch({
          type: 'report-status',
          reportId: rec.reportId,
          status: 'failed',
          attempts: rec.attempts ?? 1,
          error: String(err?.message ?? err),
        });
        emit('report:flush-failed', { reportId: rec.reportId, error: String(err?.message ?? err) });
        break;
      }
    }
    return { sent, left: store.state.outbox.length };
  }

  // 等待所有已调度的后台上报落定（测试/bench 用；业务代码不需要 await 关闭）
  function whenReportsIdle() {
    return reportChain;
  }

  // ---------------- 只读视图 ----------------

  return {
    // 命令
    open,
    toggleDraft,
    rememberPref,
    cancel,
    confirm,
    close,
    handlePageBack,
    notifySystemDismiss,
    restorePayload,
    restoreFromPersistence,
    flushOutbox,
    whenReportsIdle,
    // 查询
    get state() {
      return store.state;
    },
    get top() {
      return store.state.stack[store.state.stack.length - 1] ?? null;
    },
    get depth() {
      return store.state.stack.length;
    },
    get modal() {
      return store.state.stack.some((d) => d.modal);
    },
    getPref,
    snapshot() {
      return store.snapshot();
    },
    log() {
      return store.log();
    },
    subscribe(fn) {
      return store.subscribe(fn);
    },
  };
}
