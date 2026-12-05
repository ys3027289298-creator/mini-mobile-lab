# notch

`node --test` 跑自检（`node --test notch/test/notch.test.mjs` 只跑本模块）；
`node notch/acceptance.mjs` 跑题目三条量化结论的验收脚本，全部断言通过才退出 0。

## 横屏视频字幕被刘海切掉：三个数

1. **安全区的方向换算**：横屏时左右的安全区等于竖屏时的上下，不能只读一个方向的值。
   竖屏规范读数 `{ top: 44, bottom: 34 }`（刘海 44、Home 指示条 34），刘海转到横屏左侧
   （`direction: 'notch-left'`，本题场景）时，`rotateInsets` 给出
   `{ top: 0, right: 34, bottom: 0, left: 44 }`——字幕那一侧的左边距就是竖屏顶部的 44。
   反方向 `notch-right` 左右互换。式子的四边对应写在 `rotateInsets` 注释里。
2. **重新读取的时机**：进入全屏会隐藏状态栏、转屏动画期间系统会连续上报几帧不同的值，
   所以安全区要在每次变化时重新读（`resolveMargins` 每次由最新输入重算，不缓存进入前的值），
   再用时长等于转屏动画的窗口防抖：`ROTATION_ANIMATION_MS = 300`，
   `rotationDebounceWaitMs()` 默认就是 300ms（容差区间 240~360）。
   `replayRotation` 的窗口内只保留最后一帧、窗口终点结算一次：6 帧中间态只落一次布局，
   结算时刻 300ms，正好对齐动画结束。窗口短到 80ms 会在中途结算两次、提前用上中间帧
   （测试里有这个反例）；窗口过长则动画结束后旧布局还挂在屏上。
3. **异形屏的判定**：按设备实际形状（平台 Cutout 档案、显式标志、机型表，见
   `classifyScreenShape`），不用「安全区是否大于零」反推。老设备安全区为零只说明这里
   不需要避让，不说明屏幕规整；带状态栏 inset（如 top:20）的老设备形状仍是 `regular`，
   避让只取实测值，绝不叠加刘海固定边距。`hasPositiveInset` 保留的是旧判法，只用于对照。

三个结论与参考值的误差用 `withinTolerance(actual, expected, 0.2)` 卡两成；
期望值为 0 时要求精确为 0（老设备的额外刘海量）。

## 其余需求点

- **键盘**：底部避让对象是键盘而不是刘海。`withKeyboardInset` / `combineBottomInset`
  取 `max(安全区 bottom, 键盘高度)`，两者同时存在时谁大听谁的；键盘高度只认系统上报帧。
- **点击失效反例**：刘海/系统保留带由系统接管，用户点上去没有响应。`pointInSafe`
  判定触点是否在安全区内，`constrainRectToSafe` 把字幕、按钮矩形夹回安全框，
  保证可交互元素不落在切孔带。
- **两种做法对照**：`strategyMetrics` 对「整块内容缩进安全区」（`indent-all`，
  面积 = 安全框 275250/304500 ≈ 90.4%，成本 1 个容器收口点）和
  「只给关键元素加边距」（`key-elements`，媒体面全出血面积 304500，成本随关键元素数
  增长，字幕+控件为 2 个、成本 3）各算一次可用面积与实现成本；
  `compareAvoidanceStrategies` 按面积/成本权重排序（平分按名字字典序，结果稳定），
  `chooseAvoidanceStrategy` 再按内容重要性定取舍：视频只有少量关键元素时选
  `key-elements`，表单/文档整页关键或关键元素超过预算（默认 4）时选 `indent-all`。
  取舍原则是避让得多则内容安全但可用面积小，按内容重要性选。
- **确定性**：`replayRotation(events, options)` 是纯事件折叠，无随机、无真实时钟
  （防抖器 `createRotationDebouncer` 的时钟可注入）；同一串转屏事件重放两次，
  返回结果 `deepEqual`，边距完全相同。

基线的 `insets` / `usable` / `withinSafe` / `createDebounce` 及其 11 条原始自检
保持不变；新链路从 `rotateInsets`、`resolveMargins` 进入。

## 接到平台变化回调上的链路

平台侧只负责在安全区变化时上报新数值（iOS `viewSafeAreaInsetsDidChange`、
Android `WindowInsetsListener` / `DisplayCutout`、Web `resize` +
`visualViewport`），应用侧的固定链路是：变化回调里**重新读取**最新四边
（不要用进入全屏/转屏前缓存的值）→ `createRotationDebouncer({ animationMs: 300 })`
的 `push(最新报告)` 合并动画中间帧 → 窗口终点（动画结束回调或 300ms 定时器驱动
`tick`）拿到 `{ at, value }`，用 `resolveMargins` 算最终边距并应用一次布局。
键盘帧高度变化走同一个入口，`keyboardHeight` 经 `combineBottomInset` 与底部
安全区取大。没有真实时钟的测试和重放直接用 `replayRotation`，喂事件序列即可。

## 自检与验收

- `node --test notch/test/notch.test.mjs`：本模块 45 条测试（含基线 11 条）。
- `npm test`：仓库全部 40 个模块共 557 条测试。
- `node notch/acceptance.mjs`：题目三条量化结论 + 重放确定性的 17 项断言验收，
  全部通过退出码 0，任一不过退出码 1。
