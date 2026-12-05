# darkmode

深色模式改造的可测纯逻辑。`node --test` 跑自检（本模块 65 个用例，仓库全量 575 个）。

## 解决的问题

切深色后商品图变成负片：旧实现给整个界面加了一条全局反色规则（`.dark * { filter: invert(1) }`），
单色图标确实可见了，但含图像的容器也被一起反色。修正后的五条主线：

1. **反色范围 = 显式标注的纯色图层集合**。反色只允许作用于资源层显式标注
   `invert: true`、且通过「无彩色单色 + 矢量、不含位图」闸门的图层；
   集合在清单里逐条标注，不用通配选择器一把抓。`invertScope(layers)` 返回有效 id 集合，
   `reconcileInvertScope(layers)` 对账漏标/错标，`buildInvertCss(layers)` 只生成逐条规则，
   `findBlanketInvertRules` / `findImageInvertRules` 体检事故写法。
2. **图标按颜色数分类**。判据是资源用色去重计数 `colorCount(colors) === 1`（资源层标注）：
   单色图标用当前文字色填充（`strategy: 'current-color'`，`fill` 为主题 `fg` 或 `currentColor`）；
   多色图标必须按主题换资源（`strategy: 'swap'`，取 `variants[mode]`）。
   标注粒度由 `themeAware` 决定：只有会随主题使用的图标需要逐条标注与策略，
   不随主题的图标走 `static`。见 `classifyIcon` / `iconStrategy` / `planIcons`。
3. **监听系统主题并区分设置优先级**。`createThemeStore` 持有
   `preference: 'auto' | 'light' | 'dark'`、系统信号 `systemDark`、跟随模式下的
   `manualOverride`；优先级为 **用户强制选择 > 跟随模式下的手动覆盖（记住、持久化）> 系统信号**。
   `bindMediaQuery(mq)` 接 `matchMedia('(prefers-color-scheme: dark)')` 的 `change`
   （兼容旧 `addListener`），系统在启动后切换也实时响应；`restore` 恢复上次显式选择。
4. **两套实现对照排序**。`sumBytes` / `colorAccuracy` 各算一次包体积与视觉准确度，
   `rankRenderStrategies` 按「视觉准确度降序 → 包体积升序」排序，
   `chooseRenderStrategy` 在准确度门槛（默认 0.98）内选体积最小者。
   示例账：两套资源 246,800 B / 准确度 1.00，混合模式单层 11,200 B / 0.61
   （橙图标被算成青色、照片负片）→ 选两套资源，且单色图标用 currentColor 不另出套图。
5. **状态栏文字颜色走系统层接口**。`statusBarStyle(platform, mode, apis)` 按运行时能力探测：
   iOS `setStatusBarStyle`（深底 `light-content`）、Android `setSystemBarsAppearance`
   （浅底 `lightStatusBar: true`）；接口缺失或 Web 无此接口时返回
   `safe-margin-self-drawn`，由 `selfDrawnStatusBarLayout` 留安全边距、在应用自有层绘制。
   `statusBarContrastRatio` 校验状态栏文字对背景 ≥ 4.5（深色板约 15.3:1）。

## 验收

- `withinTolerance(measured, target, 0.2)`：三个结论的测量值按 ±20% 容差核对。
- `switchTwice(config, mode)`：同一份主题连切两次，最终颜色 `JSON` 完全一致（幂等不漂移）。
- `node darkmode/src/darkmode.mjs` 直接打印 `darkmodeAudit()` 报告。

示例清单（`DEMO_UI`，商品页：2 张商品图 + 含图卡片 + 4 个单色导航图标 + 多色品牌 logo
+ 不随主题的橙色徽章 + 状态栏）上的三个结论数：

| 结论 | 判据 | 示例测量值 |
| --- | --- | --- |
| 反色适用范围 | 显式标注 ∩ 纯色无彩矢量闸门 | **4** 个图层（4 个导航图标）；图片/含图容器入集 **0**；公式对账 `formulaHolds: true` |
| 图标分类依据 | 资源颜色去重计数是否为 **1** | 6 个图标中单色 **5**（4 个随主题 → currentColor，1 个不随主题 → static），多色 **1** → 换深色图 |
| 主题变化监听 | 系统主题信号监听器数量 / 实时性 | 挂载 **1** 个 change 监听；模拟「启动浅色→系统切深（1 次模式变更）→用户手动覆盖浅色→系统切回（覆盖下 0 次变更）→恢复跟随」全部符合优先级 |

## 主要导出

`resolve, assetFor, allowInvert, contrast`（原有契约，行为不变）；
`parseHex, normalizeColor, colorCount, isNeutralColor, invertColor, colorAccuracy`；
`invertScope, reconcileInvertScope, buildInvertCss, findBlanketInvertRules, findImageInvertRules, isBlanketSelector`；
`classifyIcon, iconStrategy, planIcons, iconThemeCss`；
`resolveTheme, normalizeSetting, createThemeStore, createThemeController, createFakeMediaQuery, createSystemThemeWatcher, watchSystemTheme, createMemoryStorage`；
`rankRenderStrategies, rankStrategies, chooseRenderStrategy, chooseStrategy, compareRenderApproaches`；
`statusBarStyle, statusBarPlan, selfDrawnStatusBarLayout, statusBarTextColor, statusBarContrastRatio, statusBarReady`；
`withinTolerance, applyOnce, switchTwice, darkmodeAudit, PALETTES, DEMO_UI, RENDER_STRATEGY_MEASUREMENTS`。
