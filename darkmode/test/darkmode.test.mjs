
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  // 原有契约
  resolve, assetFor, allowInvert, contrast,
  // 颜色工具
  parseHex, normalizeColor, colorCount, isNeutralColor, allNeutralColors,
  invertColor, colorAccuracy,
  // 反色作用域
  layerHasImage, isPureColorLayer, isVectorLayer, isInvertibleLayer,
  isExplicitlyMarkedInvert, invertScope, pureColorLayers, invertPolicyLayers,
  reconcileInvertScope, isBlanketSelector, buildInvertCss,
  findBlanketInvertRules, hasBlanketInvert, findImageInvertRules,
  // 图标分类
  classifyIcon, isMonochromeIcon, iconStrategy, planIcons, iconThemeCss, DEMO_UI,
  // 主题监听与设置
  PALETTES, normalizeSetting, resolveTheme, createMemoryStorage, createFakeMediaQuery,
  createSystemThemeWatcher, watchSystemTheme, createThemeStore, createThemeController,
  // 方案对照
  sumBytes, rankRenderStrategies, rankStrategies, chooseRenderStrategy, chooseStrategy,
  compareRenderApproaches, RENDER_STRATEGY_MEASUREMENTS,
  // 状态栏
  statusBarStyle, statusBarPlan, statusBarTextStyle, statusBarTextColor,
  statusBarContrastRatio, statusBarReady, selfDrawnStatusBarLayout, safeStatusBarLayout,
  // 验收
  withinTolerance, applyOnce, applyTheme, switchTwice, darkmodeAudit,
} from '../src/darkmode.mjs';

// ============ 原有契约（不得破坏） ============

test('自动跟随系统深色', () => {
  assert.equal(resolve('auto', true), 'dark');
});
test('自动跟随系统浅色', () => {
  assert.equal(resolve('auto', false), 'light');
});
test('强制深色', () => {
  assert.equal(resolve('dark', false), 'dark');
});
test('非法设置按浅色', () => {
  assert.equal(resolve('x', true), 'light');
});
test('浅色下用浅色资源', () => {
  assert.ok(assetFor('icon', 'light').src.includes('light'));
});
test('深色下图标可重着色', () => {
  assert.equal(assetFor('icon', 'dark').recolor, true);
});
test('深色下照片不重着色', () => {
  assert.equal(assetFor('photo', 'dark').recolor, false);
});
test('纯灰可反色', () => {
  assert.equal(allowInvert(['#000000', '#ffffff']), true);
});
test('带彩色不可反色', () => {
  assert.equal(allowInvert(['#ff6600']), false);
});
test('空列表不可反色', () => {
  assert.equal(allowInvert([]), false);
});
test('黑白对比度接近 21', () => {
  assert.ok(Math.abs(contrast('#000000', '#ffffff') - 21) < 0.1);
});
test('同色对比度为 1', () => {
  assert.ok(Math.abs(contrast('#888888', '#888888') - 1) < 1e-9);
});
test('非法色值返回 -1', () => {
  assert.equal(contrast('red', '#fff'), -1);
});

// ============ 1. 颜色基础工具 ============

test('parseHex 支持 3 位与 6 位并归一', () => {
  assert.deepEqual(parseHex('#fff'), { r: 255, g: 255, b: 255, hex: '#ffffff' });
  assert.equal(parseHex('#ff6600').hex, '#ff6600');
  assert.equal(parseHex('nope'), null);
  assert.equal(parseHex(null), null);
});
test('normalizeColor 大小写与短写归一', () => {
  assert.equal(normalizeColor('#FFF'), '#ffffff');
  assert.equal(normalizeColor('#1f2329'), '#1f2329');
  assert.equal(normalizeColor('red'), null);
});
test('colorCount 去重且忽略非法色', () => {
  assert.equal(colorCount(['#000000', '#000', '#ffffff']), 2);
  assert.equal(colorCount(['#ff6600', '#FF6600', '#ff6601']), 2);
  assert.equal(colorCount([]), 0);
});
test('无彩色判定：灰阶通过，饱和色不通过', () => {
  assert.equal(isNeutralColor('#888888'), true);
  assert.equal(isNeutralColor('#1f2329'), true);
  assert.equal(isNeutralColor('#ff6600'), false);
  assert.equal(allNeutralColors(['#000', '#fff', '#777777']), true);
  assert.equal(allNeutralColors(['#000000', '#ff6600']), false);
  assert.equal(allNeutralColors([]), false);
});
test('invertColor 是逐通道互补：橙变青、黑白互换', () => {
  assert.equal(invertColor('#000000'), '#ffffff');
  assert.equal(invertColor('#ffffff'), '#000000');
  assert.equal(invertColor('#ff6600'), '#0099ff');
  assert.equal(invertColor('bad'), invertColor('#bbaadd')); // 无 # 的 3 位 hex 也按 #bbaadd 解析
  assert.equal(invertColor('red'), null);
});
test('colorAccuracy 全命中为 1，偏差按通道容差计', () => {
  const perfect = [{ actual: [255, 255, 255], expected: [255, 255, 255] }];
  assert.equal(colorAccuracy(perfect).accuracy, 1);
  const bad = [{ actual: '#0099ff', expected: '#ff6600' }];
  const r = colorAccuracy(bad, 12);
  assert.equal(r.accuracy, 0);
  assert.ok(r.meanError > 100);
  assert.deepEqual(colorAccuracy([]), { accuracy: 1, matched: 0, total: 0, meanError: 0 });
});

// ============ 2. 反色适用范围：显式标注的纯色矢量集合 ============

test('layerHasImage 识别位图类型/标记/资源后缀', () => {
  assert.equal(layerHasImage({ kind: 'photo' }), true);
  assert.equal(layerHasImage({ kind: 'vector' }), false);
  assert.equal(layerHasImage({ containsImage: true }), true);
  assert.equal(layerHasImage({ src: 'assets/product-1.jpg' }), true);
  assert.equal(layerHasImage({ assets: [{ src: 'a.PNG' }] }), true);
  assert.equal(layerHasImage({ colors: ['#000'] }), false);
});
test('isPureColorLayer：无彩矢量通过，含图/彩色/空色不通过', () => {
  assert.equal(isPureColorLayer({ kind: 'vector', colors: ['#1f2329'] }), true);
  assert.equal(isPureColorLayer({ colors: ['#000000', '#ffffff'] }), true); // 无 kind 按矢量
  assert.equal(isPureColorLayer({ kind: 'vector', colors: ['#ff6600'] }), false);
  assert.equal(isPureColorLayer({ kind: 'image', colors: ['#000000'] }), false);
  assert.equal(isPureColorLayer({ kind: 'vector', colors: [] }), false);
});
test('isVectorLayer 区分矢量与底色块/容器', () => {
  assert.equal(isVectorLayer({ kind: 'icon' }), true);
  assert.equal(isVectorLayer({ kind: 'color' }), false);
  assert.equal(isVectorLayer({ kind: 'container' }), false);
  assert.equal(isVectorLayer({ vector: true }), true);
  assert.equal(isVectorLayer({ vector: false, kind: 'icon' }), false);
});
test('isInvertibleLayer 要求纯色且矢量', () => {
  assert.equal(isInvertibleLayer({ kind: 'vector', colors: ['#222'] }), true);
  assert.equal(isInvertibleLayer({ kind: 'color', colors: ['#fff'] }), false);
});
test('DEMO_UI 的反色作用域恰好是 4 个显式标注的导航图标', () => {
  const scope = invertScope(DEMO_UI.layers);
  assert.deepEqual(scope, ['nav-home', 'nav-cart', 'nav-user', 'settings-gear']);
  // 商品图、含图卡片、彩色 logo、橙色徽章都不在集合里
  for (const banned of ['product-photo-1', 'product-photo-2', 'product-card', 'brand-logo', 'promo-badge-layer']) {
    assert.ok(!scope.includes(banned), `${banned} 不应被反色`);
  }
});
test('标注错配会被闸门拦下：标了 invert 的商品图不进作用域', () => {
  const layers = [
    { id: 'photo', kind: 'image', src: 'p.jpg', invert: true },
    { id: 'orange-icon', kind: 'vector', colors: ['#ff6600'], invert: true },
    { id: 'gray-icon', kind: 'vector', colors: ['#333333'], invert: true },
  ];
  assert.deepEqual(invertScope(layers), ['gray-icon']);
  const rec = reconcileInvertScope(layers);
  assert.deepEqual(rec.rejectedAnnotation, ['photo', 'orange-icon']);
  assert.equal(rec.formulaHolds, false);
});
test('漏标纯色矢量层会被对账抓出', () => {
  const layers = [
    { id: 'a', kind: 'vector', colors: ['#000000'], invert: true },
    { id: 'b', kind: 'vector', colors: ['#111111'] }, // 纯色矢量但没标注
  ];
  const rec = reconcileInvertScope(layers);
  assert.deepEqual(rec.missingAnnotation, ['b']);
  assert.deepEqual(rec.effective, ['a']);
});
test('DEMO_UI 清单标注与政策集合一致，公式成立', () => {
  const rec = reconcileInvertScope(DEMO_UI.layers);
  assert.equal(rec.formulaHolds, true);
  assert.deepEqual(rec.missingAnnotation, []);
  assert.deepEqual(rec.rejectedAnnotation, []);
  assert.equal(pureColorLayers(DEMO_UI.layers).length, 7); // 含 3 个走 token 的底色块
  assert.equal(invertPolicyLayers(DEMO_UI.layers).length, 4);
});
test('isBlanketSelector 识别一把抓选择器但不误伤属性子串选择器', () => {
  assert.equal(isBlanketSelector('*'), true);
  assert.equal(isBlanketSelector('.dark *'), true);
  assert.equal(isBlanketSelector('.dark > *'), true);
  assert.equal(isBlanketSelector(''), true);
  assert.equal(isBlanketSelector('.nav [data-icon="home"]'), false);
  assert.equal(isBlanketSelector('[class*="icon"]'), false);
  assert.equal(isBlanketSelector('.nav .icon-home'), false);
});
test('buildInvertCss 只生成显式作用域规则，且用稳定 id 选择器兜底', () => {
  const css = buildInvertCss(DEMO_UI.layers);
  assert.match(css, /\.nav \[data-icon="home"\] \{/);
  assert.match(css, /filter: invert\(1\);/);
  assert.ok(!css.includes('product-photo'));
  const noSelector = buildInvertCss([{ id: 'x', kind: 'vector', colors: ['#000'], invert: true }]);
  assert.match(noSelector, /\[data-layer-id="x"\]/);
  const empty = buildInvertCss([{ id: 'p', kind: 'image', invert: true }]);
  assert.ok(empty.includes('作用域为空'));
  assert.ok(!empty.includes('filter'));
});
test('CSS 体检能抓出通配反色与图片反色事故写法', () => {
  const blanket = '.dark * { filter: invert(1); }';
  assert.equal(hasBlanketInvert(blanket), true);
  assert.equal(findBlanketInvertRules(blanket)[0].reason, 'blanket-invert');
  assert.equal(hasBlanketInvert('.nav .icon { filter: invert(1); }'), false);
  const photoBug = '.product-photo { filter: invert(1); }';
  assert.equal(findImageInvertRules(photoBug).length, 1);
  assert.equal(findImageInvertRules('.nav .icon { filter: invert(1); }').length, 0);
});

// ============ 3. 图标分类与主题资源策略 ============

test('classifyIcon 以颜色数为判据', () => {
  assert.equal(classifyIcon({ id: 'a', colors: ['#1f2329'] }).monochrome, true);
  assert.equal(classifyIcon({ id: 'a', colors: ['#1f2329'] }).strategy, 'current-color');
  assert.equal(classifyIcon({ id: 'b', colors: ['#ff6600', '#ffffff'] }).monochrome, false);
  assert.equal(classifyIcon({ id: 'b', colors: ['#ff6600', '#ffffff'] }).strategy, 'swap');
});
test('资源上的显式 monochrome 标注可在缺颜色数据时生效', () => {
  assert.equal(classifyIcon({ id: 'c', monochrome: true }).strategy, 'current-color');
  assert.equal(classifyIcon({ id: 'd', monochrome: false }).strategy, 'swap');
  assert.equal(isMonochromeIcon({ colors: ['#000'] }), true);
});
test('不随主题使用的图标粒度上不做主题策略', () => {
  const c = classifyIcon({ id: 'badge', colors: ['#ff6600'], themeAware: false });
  assert.equal(c.themeAware, false);
  assert.equal(c.strategy, 'static');
  const d = iconStrategy({ id: 'badge', src: 'badge.png', colors: ['#ff6600'], themeAware: false }, 'dark');
  assert.equal(d.strategy, 'static');
  assert.equal(d.src, 'badge.png');
  assert.equal(d.recolor, false);
});
test('单色图标深色下用主题前景色填充同一矢量资源', () => {
  const d = iconStrategy({ id: 'home', src: 'home.svg', colors: ['#1f2329'] }, 'dark', { textColor: '#e8eaed' });
  assert.equal(d.strategy, 'current-color');
  assert.equal(d.src, 'home.svg');
  assert.equal(d.fill, '#e8eaed');
  assert.equal(d.recolor, true);
  const def = iconStrategy({ id: 'home', src: 'home.svg', colors: ['#1f2329'] }, 'dark');
  assert.equal(def.fill, 'currentColor');
});
test('多色图标深色下换主题资源且不可重着色', () => {
  const icon = { id: 'logo', src: 'logo.svg', colors: ['#ff6600', '#fff'], variants: { light: 'logo-light.svg', dark: 'logo-dark.svg' } };
  const dark = iconStrategy(icon, 'dark');
  assert.equal(dark.strategy, 'swap');
  assert.equal(dark.src, 'logo-dark.svg');
  assert.equal(dark.recolor, false);
  const light = iconStrategy(icon, 'light');
  assert.equal(light.src, 'logo-light.svg');
  const noVariants = iconStrategy({ id: 'star', colors: ['#f00', '#0f0'] }, 'dark');
  assert.equal(noVariants.src, 'star-dark');
});
test('planIcons 汇总 DEMO_UI 图标分类计数', () => {
  const plan = planIcons(DEMO_UI.icons, 'dark', { textColor: PALETTES.dark.fg });
  assert.deepEqual(plan.summary, {
    total: 6, themeAware: 5, static: 1, monochrome: 5, multicolor: 1,
    currentColor: 4, swap: 1,
  });
  assert.equal(plan.items[0].fill, '#e8eaed');
  assert.equal(plan.items[4].strategy, 'swap');
});
test('浅色下单色图标用浅色主题的深色文字色', () => {
  const plan = planIcons(DEMO_UI.icons, 'light', { textColor: PALETTES.light.fg });
  const mono = plan.items.filter((i) => i.strategy === 'current-color');
  assert.equal(mono.length, 4);
  assert.ok(mono.every((i) => i.fill === '#1f2329'));
});
test('iconThemeCss 给出 currentColor 填充且明确关闭 filter', () => {
  const css = iconThemeCss();
  assert.match(css, /fill: currentColor/);
  assert.match(css, /stroke: currentColor/);
  assert.match(css, /filter: none/);
});

// ============ 4. 系统主题监听与设置优先级 ============

test('normalizeSetting 严格识别三态', () => {
  assert.equal(normalizeSetting('auto'), 'auto');
  assert.equal(normalizeSetting('dark'), 'dark');
  assert.equal(normalizeSetting('light'), 'light');
  assert.equal(normalizeSetting('x'), null);
  assert.equal(normalizeSetting(null), null);
});
test('resolveTheme 优先级：强制 > 手动覆盖 > 系统', () => {
  assert.equal(resolveTheme('auto', true), 'dark');
  assert.equal(resolveTheme('auto', false), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('light', true), 'light');
  // auto 下的手动覆盖压过系统信号
  assert.equal(resolveTheme('auto', true, 'light'), 'light');
  assert.equal(resolveTheme('auto', false, 'dark'), 'dark');
  // 强制设置压过残留覆盖
  assert.equal(resolveTheme('dark', false, 'light'), 'dark');
});
test('createMemoryStorage 可存取', () => {
  const s = createMemoryStorage({ a: '1' });
  assert.equal(s.getItem('a'), '1');
  s.setItem('b', 2);
  assert.equal(s.getItem('b'), '2');
  assert.equal(s.getItem('missing'), null);
});
test('store 初始主题由启动信号决定', () => {
  const store = createThemeStore({ preference: 'auto', systemDark: false });
  assert.equal(store.mode, 'light');
  assert.equal(store.getState().explicit, false);
  const dark = createThemeController({ setting: 'auto', systemDark: true });
  assert.equal(dark.mode, 'dark');
});
test('auto 模式下系统信号变化实时驱动模式与订阅者', () => {
  const store = createThemeStore({ preference: 'auto', systemDark: false });
  const seen = [];
  const unsub = store.subscribe((s, meta) => seen.push({ mode: s.mode, changed: meta.changed, reason: meta.reason }));
  const r = store.setSystemDark(true);
  assert.equal(r.changed, true);
  assert.equal(store.mode, 'dark');
  assert.deepEqual(seen, [{ mode: 'dark', changed: true, reason: 'system-change' }]);
  // 相同信号重复到达不产生变更
  const r2 = store.setSystemDark(true);
  assert.equal(r2.changed, false);
  unsub();
  assert.equal(store.listenerCount(), 0);
});
test('强制主题不随系统变化', () => {
  const store = createThemeStore({ preference: 'dark', systemDark: false });
  assert.equal(store.getState().explicit, true);
  store.setSystemDark(false);
  store.setSystemDark(true);
  assert.equal(store.mode, 'dark');
  const moved = store.eventLog().filter((e) => e.reason === 'system-change' && e.changed);
  assert.equal(moved.length, 0);
});
test('跟随模式下手动改过即记住，之后系统切换不再跟随', () => {
  const storage = createMemoryStorage();
  const store = createThemeStore({ preference: 'auto', systemDark: true, storage });
  assert.equal(store.mode, 'dark');
  store.manualToggle(); // 深色下手动切到浅色
  assert.equal(store.mode, 'light');
  const saved = JSON.parse(storage.getItem('mini-mobile-theme'));
  assert.equal(saved.preference, 'auto');
  assert.equal(saved.manualOverride, 'light');
  assert.equal(store.getState().explicit, true);
  // 系统切到深色：显式覆盖优先，模式保持浅色
  const r = store.setSystemDark(false);
  assert.equal(store.mode, 'light');
  assert.equal(r.changed, false);
});
test('restore 恢复上次的显式选择', () => {
  const storage = createMemoryStorage({ 'mini-mobile-theme': JSON.stringify({ preference: 'auto', manualOverride: 'dark' }) });
  const store = createThemeStore({ storage, systemDark: false });
  const r = store.restore();
  assert.equal(r.ok, true);
  assert.equal(store.mode, 'dark'); // 覆盖优先于启动时的浅色系统信号
  const forced = createThemeStore({
    storage: createMemoryStorage({ 'mini-mobile-theme': JSON.stringify({ preference: 'light', manualOverride: null }) }),
    systemDark: true,
  });
  forced.restore();
  assert.equal(forced.mode, 'light');
});
test('setPreference 非法值被拒绝且不改状态', () => {
  const store = createThemeStore({ preference: 'auto', systemDark: false });
  const r = store.setPreference('banana');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'invalid-setting');
  assert.equal(store.mode, 'light');
  const ok = store.setSetting('dark');
  assert.equal(ok.ok, true);
  assert.equal(store.mode, 'dark');
});
test('followSystem 清除手动覆盖并立即跟随当前系统', () => {
  const store = createThemeStore({ preference: 'auto', systemDark: true });
  store.manualToggle(); // → light 覆盖
  assert.equal(store.mode, 'light');
  store.followSystem();
  assert.equal(store.getState().manualOverride, null);
  assert.equal(store.mode, 'dark');
});
test('bindMediaQuery 接 change 事件并可解绑', () => {
  const store = createThemeStore({ preference: 'auto', systemDark: false });
  const mq = createFakeMediaQuery(false);
  const unbind = store.bindMediaQuery(mq);
  assert.equal(mq.handlerCount(), 1);
  mq.emit(true);
  assert.equal(store.mode, 'dark');
  unbind();
  assert.equal(mq.handlerCount(), 0);
  mq.emit(false);
  assert.equal(store.mode, 'dark'); // 解绑后不再响应
});
test('bindMediaQuery 兼容旧版 addListener 接口', () => {
  const store = createThemeStore({ preference: 'auto', systemDark: false });
  const handlers = new Set();
  const mq = {
    matches: false,
    addListener(fn) { handlers.add(fn); },
    removeListener(fn) { handlers.delete(fn); },
  };
  const unbind = store.bindMediaQuery(mq);
  handlers.forEach((fn) => fn({ matches: true }));
  assert.equal(store.mode, 'dark');
  unbind();
  assert.equal(handlers.size, 0);
});
test('createSystemThemeWatcher 独立监听并可 stop', () => {
  const mq = createFakeMediaQuery(false);
  const signals = [];
  const w = createSystemThemeWatcher(mq, (dark) => signals.push(dark));
  assert.equal(w.current, false);
  mq.emit(true);
  assert.deepEqual(signals, [true]);
  w.stop();
  mq.emit(false);
  assert.deepEqual(signals, [true]);
  assert.equal(watchSystemTheme, createSystemThemeWatcher);
});

// ============ 5. 两套实现的包体积/视觉准确度排序 ============

test('sumBytes 兼容数字与对象', () => {
  assert.equal(sumBytes([100, { bytes: 200 }, { size: 50 }]), 350);
  assert.equal(sumBytes([]), 0);
});
test('rankRenderStrategies 视觉准确度优先，同分比体积', () => {
  const ranked = rankRenderStrategies([
    { id: 'blend', bundleBytes: 11200, visualAccuracy: 0.61 },
    { id: 'dual', bundleBytes: 246800, visualAccuracy: 1.0 },
  ]);
  assert.deepEqual(ranked.map((s) => s.id), ['dual', 'blend']);
  const tie = rankRenderStrategies([
    { id: 'big', bundleBytes: 900, visualAccuracy: 0.9 },
    { id: 'small', bundleBytes: 100, visualAccuracy: 0.9 },
  ]);
  assert.deepEqual(tie.map((s) => s.id), ['small', 'big']);
  assert.equal(rankStrategies, rankRenderStrategies);
});
test('chooseRenderStrategy 达标后选体积最小，全不达标取最准', () => {
  const decision = chooseRenderStrategy(RENDER_STRATEGY_MEASUREMENTS, { minAccuracy: 0.98 });
  assert.equal(decision.chosen.id, 'dual-assets');
  const none = chooseRenderStrategy([
    { id: 'a', bundleBytes: 10, visualAccuracy: 0.5 },
    { id: 'b', bundleBytes: 20, visualAccuracy: 0.8 },
  ], { minAccuracy: 0.98 });
  assert.equal(none.chosen.id, 'b');
  assert.equal(chooseStrategy, chooseRenderStrategy);
});
test('compareRenderApproaches 给出排序与选择', () => {
  const r = compareRenderApproaches();
  assert.deepEqual(r.ranked.map((s) => s.id), ['dual-assets', 'blend-mode']);
  assert.equal(r.chosen.id, 'dual-assets');
});

// ============ 6. 状态栏样式接口与兜底 ============

test('iOS 深色下发 light-content，浅色下 default', () => {
  const dark = statusBarStyle('ios', 'dark', { setStatusBarStyle: () => {} });
  assert.equal(dark.supported, true);
  assert.equal(dark.call.api, 'setStatusBarStyle');
  assert.deepEqual(dark.call.args, [{ style: 'light-content' }]);
  assert.equal(dark.textStyle, 'light');
  const light = statusBarStyle('ios', 'light', { setStatusBarStyle: () => {} });
  assert.deepEqual(light.call.args, [{ style: 'default' }]);
  assert.equal(statusBarTextStyle('dark'), 'light');
});
test('Android 按浅色状态栏图标标志下发', () => {
  const light = statusBarStyle('android', 'light', { setSystemBarsAppearance: () => {} });
  assert.deepEqual(light.call.args, [{ lightStatusBar: true }]);
  assert.equal(light.textStyle, 'dark');
  const dark = statusBarStyle('android', 'dark', { setSystemBarsAppearance: () => {} });
  assert.deepEqual(dark.call.args, [{ lightStatusBar: false }]);
});
test('接口缺失/平台未知时走安全边距自绘兜底', () => {
  const missing = statusBarStyle('ios', 'dark', {});
  assert.equal(missing.supported, false);
  assert.equal(missing.reason, 'interface-missing');
  assert.equal(missing.fallback, 'safe-margin-self-drawn');
  const web = statusBarPlan('web', 'dark', {}, { topInset: 44 });
  assert.equal(web.supported, false);
  assert.equal(web.reason, 'unknown-platform');
  assert.equal(web.layout.safeMarginTop, 44);
});
test('状态栏文字色跟随主题且对比度达标', () => {
  assert.equal(statusBarTextColor('dark'), PALETTES.dark.fg);
  assert.equal(statusBarTextColor('light'), PALETTES.light.fg);
  assert.ok(statusBarContrastRatio('dark') > 4.5);
  assert.equal(statusBarReady('dark'), true);
  assert.equal(statusBarReady('light'), true);
});
test('selfDrawnStatusBarLayout 坐标关系正确', () => {
  const l = selfDrawnStatusBarLayout({ topInset: 44, statusBarHeight: 24 });
  assert.equal(l.safeMarginTop, 44);
  assert.ok(l.textTop >= l.safeMarginTop);
  assert.ok(l.contentTop > l.textBottom);
  const def = safeStatusBarLayout({});
  assert.ok(def.safeMarginTop >= 24);
});

// ============ 7. 验收尺：容差与幂等 ============

test('withinTolerance 20% 边界', () => {
  assert.equal(withinTolerance(0.84, 1.0), true);  // 偏差 16%
  assert.equal(withinTolerance(0.8, 1.0), true);   // 恰好 20%
  assert.equal(withinTolerance(0.7, 1.0), false);   // 偏差 30%
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(0.01, 0), false);
});
test('applyOnce/applyTheme 同输入同输出且不共享可变状态', () => {
  const config = { palette: { dark: { bg: '#121417', fg: '#e8eaed' } } };
  const a = applyOnce(config, 'dark');
  const b = applyTheme(config, 'dark');
  assert.deepEqual(a.colors, b.colors);
  a.colors.bg = '#000000';
  assert.equal(applyOnce(config, 'dark').colors.bg, '#121417');
  assert.throws(() => applyOnce(config, 'neon'), /unknown theme mode/);
});
test('switchTwice 同主题连切两次颜色完全一致', () => {
  const config = { palette: PALETTES };
  const r = switchTwice(config, 'dark');
  assert.equal(r.idempotent, true);
  assert.deepEqual(r.colors, PALETTES.dark);
  assert.deepEqual(r.firstColors, r.secondColors);
  const again = switchTwice(config, 'dark');
  assert.deepEqual(again.colors, r.colors);
});
test('darkmodeAudit 三个结论与配套检查全部自洽', () => {
  const report = darkmodeAudit();
  // 结论一：反色范围
  assert.equal(report.conclusion1_invertScope.scopeSize, 4);
  assert.deepEqual(report.conclusion1_invertScope.scopeIds, ['nav-home', 'nav-cart', 'nav-user', 'settings-gear']);
  assert.equal(report.conclusion1_invertScope.scopeContainsImage, false);
  assert.equal(report.conclusion1_invertScope.formulaHolds, true);
  assert.equal(report.conclusion1_invertScope.blanketCssDetected, true);
  assert.equal(report.conclusion1_invertScope.imageInvertCssDetected, 1);
  // 结论二：图标分类
  assert.equal(report.conclusion2_iconClassification.totalIcons, 6);
  assert.equal(report.conclusion2_iconClassification.monochromeByColorCount, 5);
  assert.equal(report.conclusion2_iconClassification.multicolorCount, 1);
  assert.equal(report.conclusion2_iconClassification.themeAwareCurrentColor, 4);
  assert.equal(report.conclusion2_iconClassification.themeAwareSwap, 1);
  assert.equal(report.conclusion2_iconClassification.staticNotThemeAware, 1);
  assert.equal(report.conclusion2_iconClassification.lightCurrentColor, true);
  // 结论三：监听与显式优先
  assert.equal(report.conclusion3_themeListening.listenerCount, 1);
  assert.equal(report.conclusion3_themeListening.unboundListenerCountAfterStop, 0);
  assert.equal(report.conclusion3_themeListening.systemDarkAfterLaunch, 'dark');
  assert.equal(report.conclusion3_themeListening.afterManualOverride, 'light');
  assert.equal(report.conclusion3_themeListening.persistedPreference, 'auto');
  assert.equal(report.conclusion3_themeListening.persistedManualOverride, 'light');
  assert.equal(report.conclusion3_themeListening.modeAfterSystemBackWhileOverride, 'light');
  assert.equal(report.conclusion3_themeListening.systemChangeEventsObserved, 2);
  assert.equal(report.conclusion3_themeListening.systemChangeAfterOverrideMovedMode, false);
  assert.equal(report.conclusion3_themeListening.afterResumeFollow, 'light');
  assert.deepEqual(report.conclusion3_themeListening.modeChangeSequence.map((e) => e.mode), ['dark', 'light']);
  // 方案选择 / 状态栏 / 幂等
  assert.equal(report.strategyComparison.chosen, 'dual-assets');
  assert.equal(report.statusBar.iosDark.call.api, 'setStatusBarStyle');
  assert.equal(report.statusBar.androidLight.call.args[0].lightStatusBar, true);
  assert.equal(report.statusBar.webFallback.supported, false);
  assert.equal(report.statusBar.contrastPasses4_5, true);
  assert.equal(report.idempotency.idempotent, true);
  assert.deepEqual(report.idempotency.colors, PALETTES.dark);
});
test('darkmodeAudit 两次运行结果确定性一致', () => {
  const a = JSON.stringify(darkmodeAudit());
  const b = JSON.stringify(darkmodeAudit());
  assert.equal(a, b);
});
