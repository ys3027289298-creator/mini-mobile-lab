
// 分享：渠道筛选（安装 × 内容支持）、按能力降级、超时兜底。
//
// 用户反馈的三个事故点，这里逐一接住：
// 1) 目标应用没装：不再把配置里的渠道全列出来，能展示的 = 已安装 ∩ 支持内容；
//    被过滤掉的未安装渠道带上 reason，UI 可以提示「未安装」而不是静默。
// 2) 内容类型不支持：不默认带图片硬发，按渠道能力降级（图 → 文本 + 摘要页链接 → 文本）。
// 3) 回调丢失：每个渠道按「历史回调耗时 P90」定超时，到点就当结束；
//    超时之后的晚到回调直接丢弃，不会再把界面从「已完成」翻回「分享中」。
//
// 所有时间由外部注入（now / timers），渠道列表与超时阈值只由输入决定：
// 同一份分享内容重放两次得到同样的渠道列表与同样的超时值。
import {
  canCarry,
  contentTypeOf,
  degradeFor,
  filterTargets,
  isInstalled,
  timeoutFor,
  DEFAULT_TIMEOUT,
} from './channel.mjs';

const DEFAULT_TIMER = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h),
};

export function createShare({
  maxSize = 5 * 1024 * 1024,
  defaultTimeoutMs = DEFAULT_TIMEOUT.defaultMs,
  // 每个渠道的历史回调耗时样本：channelId -> number[]（毫秒）
  latencies = {},
  timeoutOptions = {},
  timers = DEFAULT_TIMER,
  now = () => Date.now(),
} = {}) {
  return {
    // 目标按能力过滤（保留旧接口）：不支持图片的目标不能出现在图片分享里
    targetsFor({ hasImage = false, hasText = true }, targets) {
      return targets.filter((t) => {
        if (hasImage && !t.supportsImage) return false;
        if (hasText && !t.supportsText) return false;
        return true;
      });
    },

    // 新入口：渠道展示必须同时满足「已安装」与「能承载当前内容」。
    // 顺序只由输入决定；同一份渠道配置重放两次得到同一份列表。
    channelsFor(payload, targets) {
      return filterTargets(targets, { contentType: contentTypeOf(payload) });
    },

    // 一次分享前的完整计划：每个配置渠道最终是「可展示并发送」「降级后发送」还是「隐藏」。
    // 隐藏的带原因，UI 据此提示（这正是「点了没反应」的修复点）。
    plan(targets, payload = {}) {
      if (!Array.isArray(targets)) return { send: [], hidden: [] };
      const send = [];
      const hidden = [];
      for (const t of targets) {
        if (!isInstalled(t)) { hidden.push({ id: t.id, reason: 'not_installed' }); continue; }
        const d = degradeFor(t, payload);
        // 隐藏的原因直接沿用降级的最后一步，UI 能区分「不收这类内容」与「降级后什么都不剩」
        if (d.kind === 'none') {
          hidden.push({ id: t.id, reason: d.steps[d.steps.length - 1] ?? 'unsupported' });
          continue;
        }
        send.push({
          id: t.id,
          contentType: d.kind,
          payload: d.payload,
          steps: d.steps,
          timeoutMs: this.timeoutMsFor(t.id),
        });
      }
      return { send, hidden };
    },

    // 回传超时：按该渠道历史耗时 P90 定，夹在 [floor, 用户耐心上限]。
    // 没有历史样本用全局兜底值。
    timeoutMsFor(channelId, opts = {}) {
      const samples = latencies[channelId];
      if (!Array.isArray(samples) || !samples.length) return defaultTimeoutMs;
      return timeoutFor(samples, { ...timeoutOptions, ...opts });
    },

    // 分享内容校验：尺寸与数量
    validate({ imageBytes = 0, images = 0, text = '' }) {
      const issues = [];
      if (imageBytes > maxSize) issues.push('image_too_large');
      if (images > 9) issues.push('too_many_images');
      if (!text && !images) issues.push('empty');
      return { ok: issues.length === 0, issues };
    },

    async share(target, payload, run) {
      const v = this.validate(payload);
      if (!v.ok) return { ok: false, reason: 'invalid', issues: v.issues };
      try {
        const r = await run(target, payload);
        return { ok: true, value: r };
      } catch (err) {
        // 用户取消不是失败，要区分
        if (err && err.code === 'USER_CANCELLED') return { ok: false, reason: 'cancelled' };
        return { ok: false, reason: 'error', error: err?.message };
      }
    },

    // 带超时兜底的分享：没装/不支持内容直接拦下并给原因；
    // 超时后当结束处理，晚到回调被丢弃并计数，界面不会一直停在「分享中」。
    async shareWithTimeout(target, payload, run, { timeoutMs, timer = timers } = {}) {
      const v = this.validate(payload);
      if (!v.ok) return { ok: false, reason: 'invalid', issues: v.issues };
      if (!isInstalled(target)) {
        return { ok: false, reason: 'not_installed', id: target?.id, showInstallHint: true };
      }
      const d = degradeFor(target, payload);
      if (d.kind === 'none') {
        return { ok: false, reason: 'unsupported', id: target?.id, steps: d.steps };
      }
      const ms = timeoutMs ?? this.timeoutMsFor(target.id);
      const startedAt = now();
      let settled = false;
      let timedOut = false;
      let lateCallbacks = 0;

      const outcome = await new Promise((resolve) => {
        let handle = null;
        const finish = (r) => {
          // 第一个结果说了算：超时之后晚到的结果只计数，不改写已完成的状态
          if (settled) {
            if (r.afterTimeout) lateCallbacks++;
            return;
          }
          settled = true;
          if (handle != null) timer.clear(handle);
          resolve(r);
        };
        handle = timer.set(() => {
          timedOut = true;
          finish({ ok: false, reason: 'timeout', id: target?.id, timeoutMs: ms });
        }, ms);
        Promise.resolve()
          .then(() => run(target, d.payload))
          .then((value) => finish({ ok: true, reason: 'shared', value, id: target?.id, contentType: d.kind, afterTimeout: timedOut }))
          .catch((err) => {
            const late = timedOut;
            if (err && err.code === 'USER_CANCELLED') {
              return finish({ ok: false, reason: 'cancelled', id: target?.id, afterTimeout: late });
            }
            finish({ ok: false, reason: 'error', id: target?.id, error: err?.message, afterTimeout: late });
          });
      });

      return {
        ...outcome,
        elapsedMs: Math.max(0, now() - startedAt),
        steps: d.steps,
        // 晚到回调在超时之后才发生，用 getter 让调用方事后仍能读到计数
        get lateCallbacks() { return lateCallbacks; },
      };
    },

    // 批量：按计划发送，每渠道各自超时；返回结果与隐藏渠道汇总，便于 UI 一并提示。
    async shareAll(targets, payload, run) {
      const { send, hidden } = this.plan(targets, payload);
      const results = [];
      for (const item of send) {
        const target = targets.find((t) => t.id === item.id);
        const r = await this.shareWithTimeout(target, payload, run, { timeoutMs: item.timeoutMs });
        results.push(r);
      }
      return { results, hidden };
    },
  };
}
