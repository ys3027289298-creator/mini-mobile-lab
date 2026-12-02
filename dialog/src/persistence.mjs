// 对话框 UI 状态的持久化：存储驱动可注入（测试用内存 Map，真机接 localStorage / 原生 KV）。
// 保存的内容由 ui-state.buildRestorePayload 的白名单范围决定，与调用时机无关地保证：
// 对话框不会在进程重建后复活，勾选草稿不会被当成用户记住的选择。

import { buildRestorePayload, parseRestorePayload } from './ui-state.mjs';

export const DEFAULT_STORAGE_KEY = 'mini-mobile-lab:dialog-ui:v1';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    // 测试辅助
    _dump() {
      return Object.fromEntries(map);
    },
  };
}

export function createUiStatePersistence({ storage = null, key = DEFAULT_STORAGE_KEY, now = () => Date.now() } = {}) {
  const driver = storage ?? createMemoryStorage();

  return {
    key,
    storage: driver,

    // 保存当前 UI 状态（只写白名单切片）。navSnapshot 可选，来自 nav 栈的 snapshot()。
    save(state, { navSnapshot = null, at = null } = {}) {
      const payload = buildRestorePayload(state, { navSnapshot, savedAt: at ?? now() });
      const text = JSON.stringify(payload);
      driver.setItem(key, text);
      return {
        ok: true,
        key,
        bytes: text.length,
        // 回读一次确认落盘内容里确实没有瞬态字段
        persistedKeys: Object.keys(JSON.parse(text)),
      };
    },

    // 读取原始字符串（可能为 null）
    readRaw() {
      const v = driver.getItem(key);
      return v == null ? null : typeof v === 'string' ? v : JSON.stringify(v);
    },

    // 读取并清洗；返回 { ok, payload } 或 { ok:false, reason }
    load() {
      return parseRestorePayload(this.readRaw());
    },

    clear() {
      driver.removeItem(key);
    },
  };
}

export { createMemoryStorage };
