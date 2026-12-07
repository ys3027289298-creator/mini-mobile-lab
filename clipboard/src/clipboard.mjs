
// 剪贴板：多格式、敏感拦截、历史、去重
export function write(payload) {
  const formats = Object.keys(payload ?? {});
  if (!formats.length) return { ok: false, reason: "empty" };
  return { ok: true, formats };
}

// 敏感：密码框里的内容不能进历史，判断依据是输入框的类型标记
export function sensitive(ctx) {
  if (ctx.secureField) return { block: true, reason: "secure_field" };
  if (ctx.appFlagged) return { block: true, reason: "app_flag" };
  return { block: false };
}

// 去重：连续复制同一段内容只留一条，否则历史里全是重复
export function push(history, entry, { limit = 50 } = {}) {
  const last = history[0];
  if (last && last.text === entry.text) return { history, merged: true };
  return { history: [entry, ...history].slice(0, limit), merged: false };
}

// 读取：多格式同时存在时按目标应用支持的格式挑
export function read(entry, accepts) {
  for (const a of accepts ?? []) {
    if (entry.formats?.[a] !== undefined) return { format: a, value: entry.formats[a] };
  }
  return { format: null };
}
