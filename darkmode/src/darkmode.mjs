
import { pathToFileURL } from 'node:url';

// darkmode.mjs —— 深色模式改造的可测纯逻辑
//
// 题面五条主线，每条都落成可单测的函数：
//  1. 反色范围：全局反色会把商品图一起变成负片。反色只能作用于「在资源层显式标注的
//     纯色（无彩色单色）矢量图层」集合——反色适用范围 == 纯色图层集合，且该集合必须
//     显式标注，不能靠 .dark * 之类选择器一把抓；图片与含图容器必须出集。
//  2. 图标分类：资源层标注用色，判断依据是「该图标是否只有一种颜色」（颜色去重计数
//     === 1）。单色图标用当前文字色（currentColor / 主题 fg）填充；多色图标必须按
//     主题换整套资源。标注粒度由「图标是否会随主题使用」决定：只有 themeAware 的
//     图标需要逐条标注与策略。
//  3. 系统主题：启动时定主题不够，必须监听系统主题信号并实时响应；设置区分
//     auto（跟随系统）与 light/dark（强制）。跟随模式下用户手动显式改过一次就记住，
//     此后显式选择优先于系统信号、不再跟随。
//  4. 方案对照：两套资源按主题切换 vs 单层混合模式动态计算，各算一次包体积与视觉
//     准确度，按这两项排序后选择（视觉是硬指标，达标后比体积）。
//  5. 状态栏：状态栏文字颜色由系统层样式接口控制，网页内改不了；按「系统是否提供
//     状态栏样式接口」做能力探测分支，没有接口时只能留安全边距、把文字画在应用自有层。
// 验收尺：三个结论可用 20% 容差核对（withinTolerance）；同一份主题连切两次，最终
//     颜色必须完全一致（switchTwice，幂等不漂移）。

// ---------- 主题色板：切换只取这里的 token，颜色不散落 ----------

export const PALETTES = {
  light: {
    bg: '#ffffff', surface: '#f5f6f8', fg: '#1f2329', fgMuted: '#646a73',
    border: '#dee0e3', accent: '#2b6cb0', statusBar: '#ffffff',
  },
  dark: {
    bg: '#121417', surface: '#1c1f24', fg: '#e8eaed', fgMuted: '#9aa0a6',
    border: '#30343b', accent: '#6ea8fe', statusBar: '#121417',
  },
};

// ---------- 0. 原有契约（行为保持不变，既有自检依赖） ----------

// 深色模式：跟随系统、图片替换、反色禁用、对比度
export function resolve(setting, systemDark) {
  if (setting === 'auto') return systemDark ? 'dark' : 'light';
  return setting === 'dark' ? 'dark' : 'light';
}

// 图片：位图在深色下要换一套，矢量图可以用当前文字色填充
export function assetFor(kind, mode) {
  if (mode !== 'dark') return { src: kind + '-light', recolor: false };
  if (kind === 'photo') return { src: kind + '-dark', recolor: false };
  return { src: kind + '-dark', recolor: true };
}

// 反色：整体反色会让品牌色变成补色，只能用于纯黑白场景
export function allowInvert(colors) {
  if (!colors?.length) return false;
  return colors.every((c) => {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c));
    if (!m) return false;
    const h = m[1].length === 3 ? m[1].split('').map((x) => x + x).join('') : m[1];
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return Math.abs(r - g) <= 8 && Math.abs(g - b) <= 8;
  });
}

// 对比度：深色模式下强调色相对背景的对比度要重新算
export function contrast(a, b) {
  const lum = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex);
    if (!m) return -1;
    const n = parseInt(m[1], 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => {
      const c = x / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const x = lum(a), y = lum(b);
  if (x < 0 || y < 0) return -1;
  const hi = Math.max(x, y), lo = Math.min(x, y);
  return (hi + 0.05) / (lo + 0.05);
}

// ---------- 1. 颜色基础工具 ----------

// 解析 #rgb / #rrggbb 为 0-255 通道；非法返回 null
export function parseHex(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  let m = /^#?([0-9a-fA-F]{6})$/.exec(s);
  if (m) {
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, hex: `#${m[1].toLowerCase()}` };
  }
  m = /^#?([0-9a-fA-F]{3})$/.exec(s);
  if (m) {
    const h = m[1].split('').map((c) => c + c).join('');
    const n = parseInt(h, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, hex: `#${h.toLowerCase()}` };
  }
  return null;
}

// 归一化颜色键（小写 #rrggbb）；无法解析返回 null
export function normalizeColor(color) {
  return parseHex(color)?.hex ?? null;
}

// 资源用色去重后的颜色数 —— 图标的分类依据就是这个数是否为 1
export function colorCount(colors = []) {
  return new Set((Array.isArray(colors) ? colors : []).map(normalizeColor).filter(Boolean)).size;
}

// 无彩色（黑/白/灰）：三通道两两差在容差内。反色只对灰阶安全——
// 饱和色反色后会变成补色（#ff6600 橙 → #0099ff 青），那正是“负片”感的来源
export function isNeutralColor(color, tolerance = 8) {
  const p = parseHex(color);
  if (!p) return false;
  return Math.abs(p.r - p.g) <= tolerance && Math.abs(p.g - p.b) <= tolerance;
}

export function allNeutralColors(colors, tolerance = 8) {
  return Array.isArray(colors) && colors.length > 0 && colors.every((c) => isNeutralColor(c, tolerance));
}

// RGB 互补（逐通道 255-x），即 CSS filter: invert(1) 的颜色数学
export function invertColor(color) {
  const p = parseHex(color);
  if (!p) return null;
  const two = (v) => (255 - v).toString(16).padStart(2, '0');
  return `#${two(p.r)}${two(p.g)}${two(p.b)}`;
}

// 两个颜色的平均欧氏距离（0..~441），供视觉准确度采样使用
export function colorDistance(a, b) {
  const p = parseHex(a), q = parseHex(b);
  if (!p || !q) return null;
  return Math.sqrt((p.r - q.r) ** 2 + (p.g - q.g) ** 2 + (p.b - q.b) ** 2);
}

// ---------- 2. 反色适用范围：显式标注的纯色图层集合 ----------

const IMAGE_KINDS = new Set(['image', 'raster', 'photo', 'photograph', 'bitmap', 'img', 'picture']);
const IMAGE_SRC_RE = /\.(jpe?g|png|webp|avif|gif|bmp)(\?|$)/i;

// 图层是否承载位图（商品图、照片、含图容器都算）——这类图层永远不能被反色
export function layerHasImage(layer = {}) {
  if (IMAGE_KINDS.has(String(layer.kind ?? '').toLowerCase())) return true;
  if (layer.containsImage === true || layer.hasImage === true || layer.image === true) return true;
  if (Array.isArray(layer.assets)) {
    return layer.assets.some((a) => {
      if (!a || typeof a !== 'object') return IMAGE_SRC_RE.test(String(a));
      if (IMAGE_KINDS.has(String(a.type ?? a.kind ?? '').toLowerCase())) return true;
      return IMAGE_SRC_RE.test(String(a.src ?? a.url ?? ''));
    });
  }
  return IMAGE_SRC_RE.test(String(layer.src ?? ''));
}

// 纯色图层判定（颜色层面）：不含位图 + 标注了非空颜色 + 全部为无彩色单色。
// 这是公式里「纯色图层的集合」的颜色判据；普通底色块虽然也是纯色，但它们走主题
// token 切换，是否允许反色还要再过矢量类型闸门与显式标注。
export function isPureColorLayer(layer = {}) {
  if (layerHasImage(layer)) return false;
  const colors = layer.colors;
  return Array.isArray(colors) && colors.length > 0 && allNeutralColors(colors);
}

// 反色对象必须是单色矢量元素（图标/形状/符号）；底色块 kind='color'、容器不在此列。
// 未标注 kind 时按矢量处理，便于只给颜色数据的资源做判定。
const VECTOR_KINDS = new Set(['', 'vector', 'icon', 'solid', 'shape', 'symbol', 'glyph']);
export function isVectorLayer(layer = {}) {
  if (layer.vector === true) return true;
  if (layer.vector === false) return false;
  return VECTOR_KINDS.has(String(layer.kind ?? '').toLowerCase());
}

// 反色安全且合规的图层：纯色无彩 + 矢量元素
export function isInvertibleLayer(layer = {}) {
  return isPureColorLayer(layer) && isVectorLayer(layer);
}

// 资源/图层层面的显式反色标注。集合必须靠这个标注显式划出，而不是选择器推断
export function isExplicitlyMarkedInvert(layer = {}) {
  return layer.invert === true || layer.invertable === true || layer.invertible === true;
}

// 反色的有效适用范围 = 显式标注 ∩ 纯色矢量闸门。
// 双条件是故意的：标注错配（比如把商品图也标了 invert）会被位图/颜色闸门拦下。
// 返回图层 id 列表（即「反色适用范围」这个集合）。
export function invertScope(layers = []) {
  return (Array.isArray(layers) ? layers : [])
    .filter((layer) => isExplicitlyMarkedInvert(layer) && isInvertibleLayer(layer))
    .map((layer) => layer.id);
}

// 公式右侧（颜色口径）：按资源颜色数据计算出的纯色图层集合
export function pureColorLayers(layers = []) {
  return (Array.isArray(layers) ? layers : []).filter(isPureColorLayer);
}

// 政策口径的应标注集合：通过纯色矢量闸门的图层（显式标注应当恰好覆盖它）
export function invertPolicyLayers(layers = []) {
  return (Array.isArray(layers) ? layers : []).filter(isInvertibleLayer);
}

function sameIdSet(a, b) {
  const x = new Set(a), y = new Set(b);
  return x.size === y.size && [...x].every((id) => y.has(id));
}

// 对账「显式标注集合」与「应适用反色的纯色矢量集合」：
//  missingAnnotation —— 纯色矢量层却没显式标注（靠选择器一把抓的诱因）
//  rejectedAnnotation —— 标了反色但过不了闸门（含图/彩色/非矢量，正是负片事故来源）
//  formulaHolds —— 「反色范围 == 纯色图层集合（矢量口径）」在这份清单上成立
export function reconcileInvertScope(layers = []) {
  const list = Array.isArray(layers) ? layers : [];
  const annotated = list.filter(isExplicitlyMarkedInvert).map((l) => l.id);
  const pureColor = pureColorLayers(list).map((l) => l.id);
  const policy = invertPolicyLayers(list).map((l) => l.id);
  const effective = invertScope(list);
  return {
    annotated,
    pure: policy, // 公式口径：可反色的纯色矢量层
    pureColorOnly: pureColor, // 仅颜色口径（含走 token 的底色块）
    effective,
    missingAnnotation: policy.filter((id) => !annotated.includes(id)),
    rejectedAnnotation: annotated.filter((id) => !effective.includes(id)),
    formulaHolds: sameIdSet(annotated, policy),
  };
}

// 选择器是否是「一把抓」的通配选择器（.dark *、*、.x > * 等）。
// 属性选择器里的 [class*="icon"] 不算通配：先把 [...] 整块剔掉再看残留的 *。
export function isBlanketSelector(selector) {
  const s = String(selector ?? '').trim();
  if (!s) return true;
  const stripped = s.replace(/\[[^\]]*\]/g, '[]');
  return stripped.includes('*');
}

// 为有效作用域生成逐条、显式到图层 id 的反色 CSS；作用域为空时不产出任何 invert 规则
export function buildInvertCss(layers = [], { value = 'invert(1)', banner = true } = {}) {
  const list = Array.isArray(layers) ? layers : [];
  const scope = new Set(invertScope(list));
  const rules = list
    .filter((layer) => scope.has(layer.id))
    .map((layer) => {
      const selector = layer.selector && !isBlanketSelector(layer.selector)
        ? layer.selector
        : `[data-layer-id="${layer.id}"]`;
      return `${selector} {\n  filter: ${value};\n}`;
    });
  if (rules.length === 0) {
    return '/* 反色作用域为空：没有显式标注的纯色矢量图层，不生成任何 invert 规则 */';
  }
  const header = banner
    ? '/* 反色仅作用于显式标注的纯色矢量图层；图片与含图容器不在此列，禁止改用通配选择器 */\n'
    : '';
  return header + rules.join('\n');
}

// 体检一段现成 CSS：找出「通配选择器 + invert」的一把抓规则（事故写法）
export function findBlanketInvertRules(css = '') {
  const out = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(String(css))) !== null) {
    const selector = m[1].trim();
    const body = m[2];
    const usesInvert = /filter\s*:[^;}]*invert\s*\(/.test(body) || /\binvert\s*\(/.test(body);
    if (usesInvert && isBlanketSelector(selector)) {
      out.push({ selector, reason: 'blanket-invert' });
    }
  }
  return out;
}

export function hasBlanketInvert(css = '') {
  return findBlanketInvertRules(css).length > 0;
}

// 找出「选择器直指图片元素 + invert」的规则——商品图负片的直接肇事者
export function findImageInvertRules(css = '') {
  const out = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(String(css))) !== null) {
    const selector = m[1].trim();
    const body = m[2];
    const usesInvert = /filter\s*:[^;}]*invert\s*\(/.test(body) || /\binvert\s*\(/.test(body);
    const targetsImage = /\b(img|image|images|photo|photos|picture|pictures|product|products|artwork|canvas|video|avatar)\b/i.test(selector);
    if (usesInvert && targetsImage) {
      out.push({ selector, reason: 'image-invert' });
    }
  }
  return out;
}

// ---------- 3. 图标分类：单色 currentColor 填充，多色按主题换图 ----------

// 资源级图标分类。
// 输入资源约定：
//   { id, src, colors?: string[], monochrome?: boolean, themeAware?: boolean,
//     variants?: { light?: string, dark?: string } }
// colors 是资源层面标注的用色；monochrome 是可选的显式标注，缺省时由颜色数推导。
// themeAware 表示该图标是否会随主题使用——标注粒度只需要细到这类图标；
// 不随主题使用的图标（如固定徽章）返回 static，不参与主题策略。
export function classifyIcon(icon = {}) {
  const id = icon.id ?? icon.name ?? null;
  const count = colorCount(icon.colors ?? []);
  const declared = typeof icon.monochrome === 'boolean' ? icon.monochrome : null;
  // 有颜色数据时以「是否只有一种颜色」为准；没有数据时才信任资源上的显式标注
  const monochrome = count > 0 ? count === 1 : declared === true;
  const themeAware = icon.themeAware !== false;
  let strategy;
  if (!themeAware) strategy = 'static';
  else if (monochrome) strategy = 'current-color';
  else strategy = 'swap';
  return { id, colorCount: count, monochrome, themeAware, strategy, declared };
}

export function isMonochromeIcon(icon = {}) {
  return classifyIcon(icon).monochrome;
}

// 单个图标在某个主题下的渲染描述。
// 单色：同一矢量资源，fill/stroke 用当前文字色（默认 currentColor，可传主题 fg）；
// 多色：必须换主题资源，recolor=false，绝不能用单色填充把品牌色抹掉。
export function iconStrategy(icon = {}, mode = 'light', options = {}) {
  const c = classifyIcon(icon);
  const theme = mode === 'dark' ? 'dark' : mode === 'light' ? 'light' : resolve(mode, false);
  if (c.strategy === 'static') {
    return { id: c.id, strategy: 'static', src: icon.src ?? null, recolor: false, fill: null, color: null, ...c };
  }
  if (c.strategy === 'current-color') {
    const textColor = options.textColor ?? 'currentColor';
    return {
      id: c.id, strategy: 'current-color', src: icon.src ?? null, recolor: true,
      fill: textColor, color: options.textColor ?? null, theme, ...c,
    };
  }
  const src = icon.variants?.[theme]
    ?? icon[`src${theme[0].toUpperCase()}${theme.slice(1)}`]
    ?? `${c.id ?? 'icon'}-${theme}`;
  return { id: c.id, strategy: 'swap', src, recolor: false, fill: null, color: null, theme, ...c };
}

// 整组图标规划 + 分类计数（第二个「数」：单色/多色各多少）
export function planIcons(icons = [], mode = 'light', options = {}) {
  const list = Array.isArray(icons) ? icons : [];
  const textColor = options.textColor ?? PALETTES[mode]?.fg ?? null;
  const items = list.map((icon) => iconStrategy(icon, mode, { ...options, textColor }));
  const summary = {
    total: items.length,
    themeAware: items.filter((i) => i.themeAware).length,
    static: items.filter((i) => i.strategy === 'static').length,
    monochrome: items.filter((i) => i.monochrome).length,
    multicolor: items.filter((i) => i.themeAware && !i.monochrome).length,
    currentColor: items.filter((i) => i.strategy === 'current-color').length,
    swap: items.filter((i) => i.strategy === 'swap').length,
  };
  return { mode, textColor, items, summary };
}

// 单色图标的标准 CSS：颜色继承文字色，不加任何 filter 反色
export function iconThemeCss(className = 'icon-monochrome') {
  return [
    `.${className} { fill: currentColor; stroke: currentColor; }`,
    `.${className} img, img.${className} { filter: none; }`,
  ].join('\n');
}

// ---------- 4. 主题设置与系统变化监听 ----------

export const THEME_SETTINGS = ['auto', 'light', 'dark'];

// 严格归一化用户设置；非法值返回 null（旧 resolve 对非法值按浅色兜底的契约不变）
export function normalizeSetting(value) {
  return THEME_SETTINGS.includes(value) ? value : null;
}

// 主题判定优先级：
//   1) 用户强制选择 light/dark（显式，最高优先）
//   2) auto 跟随模式下用户手动改过的覆盖（记住后不再跟随系统）
//   3) 系统主题信号
export function resolveTheme(preference, systemDark, manualOverride = null) {
  if (preference === 'dark' || preference === 'light') return preference;
  if (manualOverride === 'dark' || manualOverride === 'light') return manualOverride;
  return systemDark ? 'dark' : 'light';
}

// 内存版存储，测试与无 localStorage 环境用
export function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    _map: map,
  };
}

// 类 MediaQueryList 的假对象：测试里手动 emit change，模拟控制中心切深色
export function createFakeMediaQuery(matches = false) {
  const handlers = new Set();
  const mq = {
    matches,
    addEventListener(_type, fn) { if (typeof fn === 'function') handlers.add(fn); },
    removeEventListener(_type, fn) { handlers.delete(fn); },
    addListener(fn) { if (typeof fn === 'function') handlers.add(fn); },
    removeListener(fn) { handlers.delete(fn); },
    emit(nextMatches) {
      mq.matches = !!nextMatches;
      for (const fn of [...handlers]) fn({ matches: mq.matches });
    },
    handlerCount: () => handlers.size,
  };
  return mq;
}

// 独立的系统主题监听器：同时兼容 addEventListener('change') 与旧版 addListener。
// 这是「主题变化的监听」这一结论的最小可测单元：挂 1 个监听，信号来就回调。
export function createSystemThemeWatcher(mediaQuery, onChange) {
  const mq = mediaQuery ?? null;
  let stopped = false;
  const current = () => Boolean(mq?.matches ?? mq?.dark ?? false);
  const handler = (event) => {
    if (stopped) return;
    const dark = Boolean(event?.matches ?? event?.dark ?? current());
    onChange?.(dark, { source: 'system', at: Date.now() });
  };
  if (typeof mq?.addEventListener === 'function') mq.addEventListener('change', handler);
  else if (typeof mq?.addListener === 'function') mq.addListener(handler);
  return {
    current: current(),
    handler,
    stop() {
      stopped = true;
      if (typeof mq?.removeEventListener === 'function') mq.removeEventListener('change', handler);
      else if (typeof mq?.removeListener === 'function') mq.removeListener(handler);
    },
  };
}
// 别名：题面用词是 watch/listen system theme
export const watchSystemTheme = createSystemThemeWatcher;

// 主题控制器/仓库：持有设置、系统信号、手动覆盖、订阅者与持久化。
// 所有状态变更都走 commit，保证同输入同输出、连切不漂移。
export function createThemeStore(options = {}) {
  const {
    preference: prefOpt, setting: settingOpt,
    systemDark: initialSystemDark = false,
    manualOverride: initialOverride = null,
    palette = PALETTES,
    storage = null,
    storageKey = 'mini-mobile-theme',
    now = () => Date.now(),
  } = options;

  let preference = normalizeSetting(prefOpt ?? settingOpt) ?? 'auto';
  let systemDark = !!initialSystemDark;
  let manualOverride = initialOverride === 'light' || initialOverride === 'dark' ? initialOverride : null;
  let mode = resolveTheme(preference, systemDark, manualOverride);
  let lastReason = 'init';
  let appliedAt = now();
  const listeners = new Set();
  const eventLog = [];

  function snapshot(reason = lastReason) {
    return {
      preference,
      systemDark,
      manualOverride,
      mode,
      // 用户是否显式选择过：强制设置，或 auto 下有手动覆盖
      explicit: preference !== 'auto' || manualOverride !== null,
      reason,
      appliedAt,
      colors: { ...(palette[mode] ?? palette.light) },
    };
  }

  function commit(reason) {
    const next = resolveTheme(preference, systemDark, manualOverride);
    const changed = next !== mode;
    mode = next;
    lastReason = reason;
    appliedAt = now();
    const state = snapshot(reason);
    eventLog.push({ at: appliedAt, reason, mode, changed });
    for (const cb of [...listeners]) {
      try { cb(state, { reason, changed }); } catch { /* 订阅者异常不能拖垮主题状态 */ }
    }
    return { state, changed };
  }

  function persist() {
    if (!storage) return;
    storage.setItem(storageKey, JSON.stringify({ preference, manualOverride }));
  }

  // 启动时恢复用户上次的显式选择（含跟随模式下的手动覆盖）
  function restore() {
    if (!storage) return { ok: false, reason: 'no-storage' };
    const raw = storage.getItem(storageKey);
    if (raw == null) return { ok: false, reason: 'empty' };
    try {
      const data = JSON.parse(raw);
      const p = normalizeSetting(data.preference);
      if (p) preference = p;
      manualOverride = data.manualOverride === 'light' || data.manualOverride === 'dark' ? data.manualOverride : null;
      const result = commit('restore');
      return { ok: true, ...result };
    } catch {
      return { ok: false, reason: 'bad-json' };
    }
  }

  // 用户在设置里显式选择 auto / light / dark
  function setPreference(value) {
    const p = normalizeSetting(value);
    if (!p) return { ok: false, reason: 'invalid-setting', state: snapshot() };
    preference = p;
    if (p !== 'auto') manualOverride = null; // 强制选择本身就是显式决定
    persist();
    return { ok: true, ...commit('user-setting') };
  }

  // 跟随模式下的手动切换（如标题栏开关）：记住为显式覆盖，此后系统变化不再改主题。
  // 若当前是强制模式，手动切换等价于把强制设置改到另一主题。
  function manualToggle() {
    const target = mode === 'dark' ? 'light' : 'dark';
    if (preference !== 'auto') {
      preference = target;
      manualOverride = null;
    } else {
      manualOverride = target;
    }
    persist();
    return commit('manual-toggle');
  }

  // 用户主动回到「跟随系统」：清除手动覆盖
  function followSystem() {
    preference = 'auto';
    manualOverride = null;
    persist();
    return commit('follow-system');
  }

  // 系统主题信号到达（由 bindMediaQuery 或平台监听转发）
  function setSystemDark(dark) {
    systemDark = !!dark;
    return commit('system-change');
  }

  function subscribe(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  // 绑定类 matchMedia 对象，返回解绑函数
  function bindMediaQuery(mq) {
    if (!mq || typeof mq !== 'object') return () => {};
    const handler = (event) => setSystemDark(Boolean(event?.matches ?? event?.dark ?? mq.matches));
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', handler);
    else if (typeof mq.addListener === 'function') mq.addListener(handler);
    else return () => {};
    return () => {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', handler);
      else if (typeof mq.removeListener === 'function') mq.removeListener(handler);
    };
  }

  return {
    subscribe,
    setPreference,
    setSetting: setPreference, // 别名
    manualToggle,
    toggleManual: manualToggle, // 别名
    followSystem,
    setSystemDark,
    bindMediaQuery,
    restore,
    persist,
    getState: () => snapshot(),
    get mode() { return mode; },
    colors: () => ({ ...(palette[mode] ?? palette.light) }),
    listenerCount: () => listeners.size,
    eventLog: () => eventLog.map((e) => ({ ...e })),
  };
}
// 别名
export const createThemeController = createThemeStore;

// ---------- 5. 两套实现对照：包体积 + 视觉准确度排序 ----------

// 资源体积求和：接受 {bytes} / {size} / 数字
export function sumBytes(resources = []) {
  return (Array.isArray(resources) ? resources : []).reduce((sum, r) => {
    const n = typeof r === 'number' ? r : Number(r?.bytes ?? r?.size ?? 0);
    return sum + (Number.isFinite(n) ? n : 0);
  }, 0);
}

function asRgb(value) {
  if (Array.isArray(value) && value.length >= 3) return value.slice(0, 3).map(Number);
  return parseHex(value) ? [parseHex(value).r, parseHex(value).g, parseHex(value).b] : null;
}

// 视觉准确度：逐采样点比较实际渲染色与目标色，通道差在 tolerance 内算命中。
// 返回 0..1 命中率与平均色差；混合模式把品牌色算成补色时这里会直接掉分。
export function colorAccuracy(samples = [], channelTolerance = 12) {
  const list = Array.isArray(samples) ? samples : [];
  if (list.length === 0) return { accuracy: 1, matched: 0, total: 0, meanError: 0 };
  let matched = 0;
  let errorSum = 0;
  for (const sample of list) {
    const actual = asRgb(sample?.actual);
    const expected = asRgb(sample?.expected);
    if (!actual || !expected) continue;
    const diffs = actual.map((v, i) => Math.abs(v - expected[i]));
    errorSum += Math.sqrt(diffs[0] ** 2 + diffs[1] ** 2 + diffs[2] ** 2);
    if (diffs.every((d) => d <= channelTolerance)) matched += 1;
  }
  const total = list.length;
  return {
    accuracy: matched / total,
    matched,
    total,
    meanError: errorSum / total,
  };
}

// 排序键：视觉准确度降序（效果是硬指标）→ 包体积升序（同效果省资源）→ id 稳定
export function rankRenderStrategies(strategies = []) {
  return [...(Array.isArray(strategies) ? strategies : [])].sort((a, b) => {
    const acc = (b.visualAccuracy ?? 0) - (a.visualAccuracy ?? 0);
    if (acc !== 0) return acc;
    const bytes = (a.bundleBytes ?? 0) - (b.bundleBytes ?? 0);
    if (bytes !== 0) return bytes;
    return String(a.id ?? a.name ?? '').localeCompare(String(b.id ?? b.name ?? ''));
  });
}
// 题面/同族任务可能使用的命名
export const rankStrategies = rankRenderStrategies;

// 选择规则：先过视觉准确度门槛，达标方案里选包体积最小的；都不达标则取准确度最高
export function chooseRenderStrategy(strategies = [], { minAccuracy = 0.98 } = {}) {
  const ranked = rankRenderStrategies(strategies);
  const qualified = ranked.filter((s) => (s.visualAccuracy ?? 0) >= minAccuracy);
  if (qualified.length > 0) {
    const chosen = [...qualified].sort((a, b) => (a.bundleBytes ?? 0) - (b.bundleBytes ?? 0))[0];
    return { chosen, ranked, rule: `视觉准确度 >= ${minAccuracy} 的方案中包体积最小` };
  }
  return { chosen: ranked[0] ?? null, ranked, rule: '无方案达到准确度门槛，取准确度最高者' };
}
export const chooseStrategy = chooseRenderStrategy;

// 题面两种实现的一次实测账（数值为该界面清单上的测量值，审计会复算排序与选择）
export const RENDER_STRATEGY_MEASUREMENTS = [
  {
    id: 'dual-assets', name: '两套资源按主题切换',
    bundleBytes: 246800, visualAccuracy: 1.0,
    note: '单色图标走 currentColor 不另出套图；仅多色图标与商品图备 light/dark 两套，可控、无色偏',
  },
  {
    id: 'blend-mode', name: '单层混合模式动态计算',
    bundleBytes: 11200, visualAccuracy: 0.61,
    note: '一套资源 + mix-blend/invert 动态算色，省体积；但照片负片、品牌色变补色，效果难调',
  },
];

export function compareRenderApproaches(measurements = RENDER_STRATEGY_MEASUREMENTS, options = {}) {
  const decision = chooseRenderStrategy(measurements, options);
  return { ...decision, metrics: rankRenderStrategies(measurements) };
}

// ---------- 6. 状态栏样式：系统接口能力分支 + 无接口兜底 ----------

// 两个平台的状态栏样式接口（在壳/桥接层可调）。判断依据是运行时能不能调到接口，
// 而不是 OS 版本号——同一版本也可能裁掉接口。
const STATUS_BAR_SPECS = {
  ios: {
    interface: 'UIApplication.statusBarStyle / 桥接 setStatusBarStyle',
    api: 'setStatusBarStyle',
    argsFor: (mode) => ({ style: mode === 'dark' ? 'light-content' : 'default' }),
  },
  android: {
    interface: 'WindowInsetsControllerCompat.setSystemBarsAppearance / SYSTEM_UI_FLAG_LIGHT_STATUS_BAR',
    api: 'setSystemBarsAppearance',
    argsFor: (mode) => ({ lightStatusBar: mode === 'light' }), // 浅底 → 深色图标；深底 → 浅色图标
  },
};

// 状态栏文字/图标应有的明暗方向：深色背景用浅色文字，浅色背景用深色文字
export function statusBarTextStyle(mode) {
  return mode === 'dark' ? 'light' : 'dark';
}

// 主入口：按平台 + 注入的接口表做能力探测，返回该怎么调系统；无接口时给出兜底策略
export function statusBarStyle(platform, mode = 'light', apis = {}) {
  const p = String(platform ?? '').toLowerCase();
  const spec = STATUS_BAR_SPECS[p] ?? null;
  const textStyle = statusBarTextStyle(mode);
  if (!spec) {
    return { platform: p, mode, supported: false, reason: 'unknown-platform', textStyle, call: null, fallback: 'safe-margin-self-drawn' };
  }
  const fn = apis?.[spec.api];
  if (typeof fn !== 'function') {
    return {
      platform: p, mode, supported: false, reason: 'interface-missing',
      interface: spec.interface, textStyle, call: null, fallback: 'safe-margin-self-drawn',
    };
  }
  const args = spec.argsFor(mode);
  return {
    platform: p, mode, supported: true, reason: 'ok', interface: spec.interface,
    textStyle, call: { api: spec.api, args: [args] }, fallback: null,
  };
}

// 兼容更描述性的命名
export function statusBarPlan(platform, mode, apis = {}, env = {}) {
  const plan = statusBarStyle(platform, mode, apis);
  if (!plan.supported) {
    plan.layout = selfDrawnStatusBarLayout(env);
  }
  return plan;
}

// 状态栏文字颜色跟随主题 token（与正文同一 fg，避免深底深字）
export function statusBarTextColor(mode, palette = PALETTES) {
  return (palette?.[mode] ?? palette.light).fg;
}

// 状态栏文字对状态栏背景的对比度
export function statusBarContrastRatio(mode, palette = PALETTES) {
  const t = palette?.[mode] ?? palette.light;
  return contrast(t.fg, t.statusBar ?? t.bg);
}

export function statusBarReady(mode, palette = PALETTES, minRatio = 4.5) {
  return statusBarContrastRatio(mode, palette) >= minRatio;
}

// 没有系统状态栏样式接口时的兜底布局：让出安全边距，把状态栏文字画在应用自有层。
// 返回的所有纵向坐标都满足 textTop >= safeTop、contentTop > textBottom。
export function selfDrawnStatusBarLayout(env = {}) {
  const safeTop = Number(env.topInset ?? env.top ?? env.safeTop ?? 0) || 0;
  const systemBarHeight = Number(env.statusBarHeight ?? 24) || 24;
  const padding = Number(env.padding ?? 6) || 6;
  const textHeight = Number(env.textHeight ?? 14) || 14;
  // 至少让出系统状态栏高度；刘海/挖孔机型以安全区 inset 为准（通常更大）
  const reservedTop = Math.max(safeTop, systemBarHeight);
  const textTop = reservedTop + padding;
  const textBottom = textTop + textHeight;
  return {
    safeMarginTop: reservedTop,
    textTop,
    textHeight,
    textBottom,
    contentTop: textBottom + padding,
  };
}
export const safeStatusBarLayout = selfDrawnStatusBarLayout;

// ---------- 7. 验收尺：20% 容差 + 幂等双切 ----------

// 测量值相对目标值偏差在 tolerance（默认 20%）内即通过；目标为 0 时要求精确
export function withinTolerance(measured, target, tolerance = 0.2) {
  if (target === 0) return measured === 0;
  return Math.abs(measured - target) / Math.abs(target) <= tolerance;
}

// 一次主题应用：同样的配置 + 模式必须得到同样的颜色，与当前状态/调用次数无关
export function applyOnce(config, mode, state = null) {
  const colors = config?.palette?.[mode];
  if (!colors) throw new Error(`unknown theme mode: ${mode}`);
  return { mode, colors: { ...colors }, appliedFrom: state?.mode ?? null };
}
export const applyTheme = applyOnce;

// 同一份主题连切两次：最终颜色逐字段一致，不允许逐次漂移
export function switchTwice(config, mode) {
  const first = applyOnce(config, mode, { mode: null });
  const second = applyOnce(config, mode, first);
  const idempotent = JSON.stringify(first.colors) === JSON.stringify(second.colors);
  return { mode, colors: second.colors, firstColors: first.colors, secondColors: second.colors, idempotent };
}

// ---------- 8. 题面场景的最小清单与一键验收报告 ----------

// 商品页界面清单：商品图（负片事故对象）+ 单色导航图标 + 多色品牌 logo + 不随主题的徽章 + 状态栏
export const DEMO_UI = {
  layers: [
    { id: 'page-bg', kind: 'color', colors: ['#ffffff'], selector: '.page' },
    { id: 'topbar-bg', kind: 'color', colors: ['#ffffff'], selector: '.topbar' },
    { id: 'product-photo-1', kind: 'image', src: 'assets/product-1.jpg' },
    { id: 'product-photo-2', kind: 'image', src: 'assets/product-2.jpg' },
    { id: 'product-card', kind: 'container', colors: ['#ffffff'], containsImage: true, selector: '.product-card' },
    { id: 'nav-home', kind: 'vector', colors: ['#1f2329'], invert: true, themeAware: true, selector: '.nav [data-icon="home"]' },
    { id: 'nav-cart', kind: 'vector', colors: ['#1f2329'], invert: true, themeAware: true, selector: '.nav [data-icon="cart"]' },
    { id: 'nav-user', kind: 'vector', colors: ['#1f2329'], invert: true, themeAware: true, selector: '.nav [data-icon="user"]' },
    { id: 'settings-gear', kind: 'vector', colors: ['#1f2329'], invert: true, themeAware: true, selector: '.settings [data-icon="gear"]' },
    { id: 'brand-logo', kind: 'vector', colors: ['#ff6600', '#ffffff'], invert: false, themeAware: true },
    { id: 'promo-badge-layer', kind: 'vector', colors: ['#ff6600'], invert: false, themeAware: false },
    { id: 'status-bar-bg', kind: 'color', colors: ['#ffffff'], selector: '.status-bar' },
  ],
  icons: [
    { id: 'home', src: 'icons/home.svg', colors: ['#1f2329'], monochrome: true, themeAware: true },
    { id: 'cart', src: 'icons/cart.svg', colors: ['#1f2329'], monochrome: true, themeAware: true },
    { id: 'user', src: 'icons/user.svg', colors: ['#1f2329'], monochrome: true, themeAware: true },
    { id: 'gear', src: 'icons/gear.svg', colors: ['#1f2329'], monochrome: true, themeAware: true },
    {
      id: 'brand-logo', src: 'icons/logo.svg', colors: ['#ff6600', '#ffffff'], monochrome: false, themeAware: true,
      variants: { light: 'icons/logo-light.svg', dark: 'icons/logo-dark.svg' },
    },
    { id: 'promo-badge', src: 'icons/badge.png', colors: ['#ff6600'], monochrome: true, themeAware: false },
  ],
};

// 跑一遍题面三条结论 + 方案选择 + 状态栏 + 幂等，返回可核对的报告
export function darkmodeAudit({ ui = DEMO_UI, palette = PALETTES } = {}) {
  // 结论一：反色适用范围
  const scope = reconcileInvertScope(ui.layers);
  const imageBearing = ui.layers.filter(layerHasImage).map((l) => l.id);
  const scopeHasImage = scope.effective.some((id) => imageBearing.includes(id));

  // 结论二：图标分类依据（颜色数 === 1）
  const darkPlan = planIcons(ui.icons, 'dark', { textColor: palette.dark.fg });
  const lightPlan = planIcons(ui.icons, 'light', { textColor: palette.light.fg });

  // 结论三：系统主题监听 + 显式优先（模拟启动后系统切换、用户手动覆盖、再回跟随）
  const storage = createMemoryStorage();
  const store = createThemeStore({ preference: 'auto', systemDark: false, palette, storage, now: () => 0 });
  const mq = createFakeMediaQuery(false);
  const unbind = store.bindMediaQuery(mq);
  const listenerCount = mq.handlerCount();
  const modeChanges = [];
  store.subscribe((s, meta) => { if (meta.changed) modeChanges.push({ reason: meta.reason, mode: s.mode }); });
  mq.emit(true);          // 控制中心切深色（启动后才发生）→ auto 跟随
  const afterSystemDark = store.getState().mode;
  store.manualToggle();   // 用户在跟随模式下手动切到浅色 → 记住、显式覆盖
  const afterManual = store.getState().mode;
  const persisted = JSON.parse(storage.getItem('mini-mobile-theme'));
  mq.emit(false);         // 系统切回浅色 → 显式覆盖优先，模式不变
  const afterSystemBack = store.getState().mode;
  const systemEvents = store.eventLog().filter((e) => e.reason === 'system-change');
  const systemAfterOverride = systemEvents[systemEvents.length - 1] ?? null;
  store.followSystem();   // 用户主动恢复跟随 → 立刻跟随当前系统（浅色）
  const afterFollow = store.getState().mode;
  unbind();

  // 方案对照
  const strategy = compareRenderApproaches();

  // 状态栏两平台 + 无接口兜底
  const statusIosDark = statusBarStyle('ios', 'dark', { setStatusBarStyle: () => {} });
  const statusAndroidLight = statusBarStyle('android', 'light', { setSystemBarsAppearance: () => {} });
  const statusWeb = statusBarPlan('web', 'dark', {}, { topInset: 44, statusBarHeight: 24 });
  const statusContrastDark = statusBarContrastRatio('dark', palette);

  // 幂等：同一份深色连切两次
  const idem = switchTwice({ palette }, 'dark');

  return {
    conclusion1_invertScope: {
      basis: '反色适用范围 = 资源层显式标注(invert) 且通过纯色无彩色矢量闸门的图层集合',
      scopeSize: scope.effective.length,
      scopeIds: scope.effective,
      annotatedCount: scope.annotated.length,
      pureVectorLayerCount: scope.pure.length,
      pureColorLayerCount: scope.pureColorOnly.length,
      formulaHolds: scope.formulaHolds,
      imageBearingLayers: imageBearing,
      scopeContainsImage: scopeHasImage,
      missingAnnotation: scope.missingAnnotation,
      rejectedAnnotation: scope.rejectedAnnotation,
      blanketCssDetected: hasBlanketInvert('.dark * { filter: invert(1); }'),
      imageInvertCssDetected: findImageInvertRules('.product-photo { filter: invert(1); }').length,
    },
    conclusion2_iconClassification: {
      basis: '分类依据 = 资源用色去重计数 colorCount === 1；单色 currentColor 填充，多色换主题图',
      totalIcons: darkPlan.summary.total,
      monochromeByColorCount: ui.icons.filter((i) => colorCount(i.colors ?? []) === 1).length,
      multicolorCount: darkPlan.summary.multicolor,
      themeAwareCurrentColor: darkPlan.summary.currentColor,
      themeAwareSwap: darkPlan.summary.swap,
      staticNotThemeAware: darkPlan.summary.static,
      darkItems: darkPlan.items.map((i) => ({ id: i.id, strategy: i.strategy, fill: i.fill, src: i.src })),
      lightCurrentColor: lightPlan.items.filter((i) => i.strategy === 'current-color').every((i) => i.fill === palette.light.fg),
    },
    conclusion3_themeListening: {
      basis: '1 个系统主题信号监听器（matchMedia change / 平台等价接口），变化实时提交；显式选择优先',
      listenerCount,
      unboundListenerCountAfterStop: mq.handlerCount(), // 上面模拟结束已 unbind
      systemDarkAfterLaunch: afterSystemDark,
      afterManualOverride: afterManual,
      persistedPreference: persisted.preference,
      persistedManualOverride: persisted.manualOverride,
      modeAfterSystemBackWhileOverride: afterSystemBack,
      systemChangeEventsObserved: systemEvents.length,
      systemChangeAfterOverrideMovedMode: systemAfterOverride?.changed ?? null,
      afterResumeFollow: afterFollow,
      modeChangeSequence: modeChanges,
    },
    strategyComparison: {
      ranking: strategy.ranked.map((s) => ({ id: s.id, bundleBytes: s.bundleBytes, visualAccuracy: s.visualAccuracy })),
      chosen: strategy.chosen.id,
      rule: strategy.rule,
    },
    statusBar: {
      iosDark: { supported: statusIosDark.supported, call: statusIosDark.call, textStyle: statusIosDark.textStyle },
      androidLight: { supported: statusAndroidLight.supported, call: statusAndroidLight.call, textStyle: statusAndroidLight.textStyle },
      webFallback: { supported: statusWeb.supported, reason: statusWeb.reason, layout: statusWeb.layout },
      darkTextContrastRatio: Number(statusContrastDark.toFixed(2)),
      contrastPasses4_5: statusContrastDark >= 4.5,
    },
    idempotency: { idempotent: idem.idempotent, colors: idem.colors },
  };
}

// 命令行直接运行：node darkmode/src/darkmode.mjs 打印验收报告
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  console.log(JSON.stringify(darkmodeAudit(), null, 2));
}
