
// 剪贴板：多格式、敏感拦截、历史、去重、过期、同步排除、读取授权

// 口令词表：命中即加权，不单独决定
const PASSWORD_WORDS = [
  'password', 'passwd', 'pwd', 'passcode',
  '密码', '口令', '验证码', '动态码',
];

// 内容特征判定：安全标记只在原生控件上生效，自绘输入框没有标记，
// 所以必须再按文本本身的特征（长度 + 字符集 + 口令词表）判一次。
// 只判 text/plain，二进制/富文本不在这里猜。
export function classifyText(text, { now = Date.now(), minEntropyLen = 8 } = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    return { sensitive: false, reason: 'non_text' };
  }
  const lower = text.toLowerCase();
  const hitWord = PASSWORD_WORDS.some((w) => lower.includes(w));
  const classes =
    (/[a-z]/.test(text) ? 1 : 0) +
    (/[A-Z]/.test(text) ? 1 : 0) +
    (/\d/.test(text) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(text) ? 1 : 0);
  const longEnough = text.length >= minEntropyLen;
  const mixed = classes >= 3;
  // 命中口令词表是更具体的信号，优先判；且限定长度避免误伤长篇正文
  if (hitWord && text.length <= 64) {
    return { sensitive: true, reason: 'password_word', at: now, hitWord: true };
  }
  // 长且混合字符集，判敏感
  if (longEnough && mixed) {
    return { sensitive: true, reason: 'content_heuristic', at: now, hitWord };
  }
  return { sensitive: false, reason: 'plain', at: now, hitWord };
}

// 敏感判定：控件标记 + 应用标记 + 内容特征，三路任一命中即拦。
// 自绘输入框 secureField 为 false，靠 classifyText 兜住。
export function sensitive(ctx = {}) {
  if (ctx.secureField) return { block: true, reason: 'secure_field' };
  if (ctx.appFlagged) return { block: true, reason: 'app_flag' };
  const text = ctx.text ?? ctx.plainText;
  if (text !== undefined) {
    const c = classifyText(text, ctx.options);
    if (c.sensitive) return { block: true, reason: c.reason };
  }
  return { block: false };
}

// 剪贴板写入的统一入口。源头（输入框侧）拦不住的场景都从这里过：
// 自绘控件没有安全标记、别处粘贴后应用又把内容写回剪贴板。
// 判定放在这一层而不是输入框那一层，来回粘贴也拦得住。
export function write(payload, ctx = {}) {
  const formats = Object.keys(payload ?? {});
  if (!formats.length) return { ok: false, reason: 'empty' };
  const text = payload['text/plain'];
  const verdict = sensitive({ ...ctx, text: ctx.text ?? text });
  if (verdict.block) {
    return { ok: false, reason: 'sensitive_blocked', detail: verdict.reason, formats };
  }
  return { ok: true, formats };
}

// 去重：连续复制同一段内容只留一条，否则历史里全是重复
export function push(history, entry, { limit = 50 } = {}) {
  const last = history[0];
  if (last && last.text === entry.text) return { history, merged: true };
  return { history: [entry, ...history].slice(0, limit), merged: false };
}

// 过期清理：历史不能无限期留着，超过 ttlMs 的记录直接删掉。
// ttl 由用户设置；返回清理后的列表和被删条数，过期与上限截断叠加生效。
export function prune(history, { now = Date.now(), ttlMs } = {}) {
  if (!ttlMs || ttlMs <= 0) return { history: [...history], removed: 0 };
  const kept = history.filter((e) => typeof e.at !== 'number' || now - e.at < ttlMs);
  return { history: kept, removed: history.length - kept.length };
}

// 入历史前统一过滤：写入口判过敏感的不允许进历史；先清过期再去重截断。
// 这是“唯一入口过滤”路线，和输入框侧的“源头拦截”共用同一份 sensitive 规则。
export function record(history, entry, opts = {}) {
  const verdict = sensitive({ text: entry.text, ...(entry.ctx ?? {}), options: opts.classifyOptions });
  if (verdict.block) {
    return { history, merged: false, blocked: true, reason: verdict.reason };
  }
  const pruned = prune(history, opts);
  const pushed = push(pruned.history, entry, opts);
  return { ...pushed, blocked: false, removed: pruned.removed };
}

// 同步排除：开跨设备同步时，敏感内容不上云。
// 规则与本地判定共用同一份 sensitive，避免两套口径漂移。
export function syncable(entry, ctx = {}) {
  const verdict = sensitive({ text: entry.text, ...(entry.ctx ?? {}), ...ctx });
  return { sync: !verdict.block, reason: verdict.block ? verdict.reason : 'ok' };
}

// 读取授权：无障碍/读屏是合法读取，但任意申请了无障碍权限的应用都能读就过宽。
// 只有当前前台应用，或用户显式授权过的应用才放行；后台应用读不到。
export function canRead(reader, { foregroundApp, granted = [] } = {}) {
  if (!reader || typeof reader.id !== 'string') return { allow: false, reason: 'bad_reader' };
  if (reader.id === foregroundApp) return { allow: true, reason: 'foreground' };
  if (granted.includes(reader.id)) return { allow: true, reason: 'explicit_grant' };
  return { allow: false, reason: 'background_not_authorized' };
}

// 读取：多格式同时存在时按目标应用支持的格式挑
export function read(entry, accepts) {
  for (const a of accepts ?? []) {
    if (entry.formats?.[a] !== undefined) return { format: a, value: entry.formats[a] };
  }
  return { format: null };
}

// 两条路线的取舍，按覆盖率与实现成本各算一次：
// - 源头拦截（输入框侧）：最早、成本低，但只覆盖带标记的原生控件，自绘控件和
//   粘贴回写绕过它，覆盖不全。
// - 唯一入口过滤（剪贴板写入侧）：所有写入都过这一道，覆盖全；成本是要收敛
//   全部写入路径并承担内容误判，需要可配置的判定规则。
// 结论：选入口过滤做底座，源头标记保留为更早的一道快速路径。
export function approachComparison() {
  return [
    { approach: 'source_intercept', coverage: 'partial', cost: 'low', coversCustomView: false, coversPasteBack: false },
    { approach: 'unified_entry_filter', coverage: 'full', cost: 'medium', coversCustomView: true, coversPasteBack: true },
  ];
}
