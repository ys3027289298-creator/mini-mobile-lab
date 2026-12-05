# 响应式列表列数：宽度监听、双阈值滞回、页面外筛选状态

对应实现：

- `orientation/src/responsive.mjs` —— 列数公式、双阈值滞回、容器宽度读取、
  resize/orientationchange 事件挂载、有状态列数布局、页面外的筛选 store、
  两种对照布局与「只在挂载时算一次」的反例。原有 `orientation.mjs`
  的方向判定/防抖函数与全部旧测试保持不变。
- `orientation/src/layout-scenario.mjs` —— 本题「可执行规格」：固定设备尺寸
  序列、确定性边界拖拽模拟、三个交付结论均由公式/规则导出。
- `orientation/test/responsive.test.mjs` —— 47 个用例，钉住三个数字、±20%
  容差带、滞回带边界、只监听方向的反例与重放确定性。
- `orientation/bench/responsive-report.mjs` —— 可复现报告 + 末尾硬断言：
  `node orientation/bench/responsive-report.mjs`（退出码 0）。

全量自检：`node --test`（含本模块新增 43 个，全部通过）。

## 1. 问题复盘

用户从竖屏转横屏后，列表还是竖屏时的列数，右边空出一大块。三段根因互不相同：

1. **监听的维度**：只监听了方向变化事件。分屏模式下窗口尺寸变了、方向没变，
   `orientationchange` 根本不触发，列表停在旧列数。
2. **临界抖动**：改成按宽度算之后，窗口在两列/三列边界附近来回变，单阈值公式
   让列数来回跳。
3. **状态存放**：转屏后列表重建，筛选条件跟着页面组件一起销毁。

各分支的反例：

- 只在挂载时算一次列数：平板开分屏后列表永远是初始列数（`createMountOnlyLayout`）。
- 固定的列数：窄屏把两列挤成 189px、宽屏右侧空 468px（`compareLayouts` 平台对照）。
- 内存态当筛选仓库：页面重载就丢（`createMemoryStorage` 重建后读不回来）。

## 2. 三个交付结论（数字与 ±20% 容差带）

| # | 结论 | 取值 | 导出方式 | ±20% 带 |
|---|---|---:|---|---|
| 1 | 监听维度：判定量 = 容器实际宽度，单列最小宽度 | **280 px** | `columnsForWidth = max(1, floor(width/280))`；`readContainerWidth` 取容器 rect | [224, 336] |
| 2 | 滞回区间：进入/退出阈值之差 | **40 px** | `HYSTERESIS_PX = 400 px/s × 100 ms`；三列进入 860 / 退出 820 | [32, 48] |
| 3 | 状态存放：筛选条件的作用域 | **session**（默认）/ **local**（跨会话） | `chooseStorageScope({ crossSession })` | 二选一 |

三个数不是手写常量：`layout-scenario.mjs` 在模块加载时用固定设备序列与
确定性拖拽模拟算出 `CONCLUSIONS`，测试把导出值、公式复算值与容差带一起钉死。

### 2.1 结论 1：监听的维度

**事件**：`resize`（分屏/自由窗口/折叠屏展开）、`orientationchange`（转屏本身）、
`visibilitychange`（后台期间可能改过尺寸，回前台补一次）。只挂方向事件是分屏
漏判的根因；只挂尺寸事件则转屏后 `resize` 在部分 WebView 里晚于首帧，方向事件
兜住它。两者都挂、判定量统一取容器宽度，才不依赖事件触发顺序。

**判定量**：`container.getBoundingClientRect().width`（内容盒，横屏/分屏都对），
`clientWidth` 兜底；量不到返回 0 按 1 列，不用 `window.innerWidth` 顶替——
分屏时窗口宽度不是列表容器宽度。

**公式**：`columns = max(1, floor(containerWidth / 280)`。

**280 px 的依据**：Material 自适应栅格小图块基线 280dp；正文卡片窄于此开始
折行。平台对照（`layoutComparisonReport`）：

| 尺寸 | 固定两列 | 自适应 |
|---|---|---|
| 390 | 2 列 × 189px（挤） | 1 列 × 390px |
| 844 | 2 列 × 416px | 3 列 × 273px |
| 1194 | 2 列 × 480px，右空 222px | 4 列 × 290px |
| 1440 | 2 列 × 480px，右空 468px | 5 列 × 278px |

**阈值扰动实验**：`minColumnWidthPx` 取 224 / 252 / 280 / 308 / 336 时，
固定设备序列里的列数最多变 1 档，五个取值都落在 [224, 336]，**结论在两成
误差内稳定**；边界宽度 559/560、839/840 另有专门用例。

**「只有 resize」的证据**：`SCENARIO_RESIZE_ONLY_STEPS` =
tablet-split-half、tablet-split-wide、desktop-narrow、desktop-wide。
测试 `只监听方向变化的旧逻辑` 把这些 `resize` 步骤从序列里去掉，复现出
「分屏后停 2 列」的旧行为；两个事件都挂后分屏正确落到 1 列。

### 2.2 结论 2：断点的滞回区间

```
H = 常见拖拽速度 × 沉降间隔 = 400 px/s × 0.1 s = 40 px
```

- 400 px/s：桌面拖窗口、平板拖分屏分隔条，实测多在 250–600 px/s，取中位。
- 100 ms：尺寸回调合并/用户停顿的时间粒度（约 6 帧），也就是「一次沉降」。
- 拖到边界时指针在停顿里的游走 ≈ `速度 × 间隔`，滞回带要盖住这段游走才不抖。

因此两列 → 三列要 **≥ 3·280 + 20 = 860**，三列 → 两列要 **< 3·280 − 20 = 820**；
`[820, 860)` 为两态都稳定的滞回带。实现用经度区间而不是逐条断点遍历：

```
up   = floor((width − H/2) / min)   // 变宽时能升到的列数
down = floor((width + H/2) / min)   // 变窄时能降到的最低列数
current < up   → count = up         // 一步到位，转屏 1→5 列不逐档停
current > down → count = down
```

**确定性边界拖拽模拟**（`simulateBoundaryDrag`：400 px/s、每 16 ms 采样、
4px 周期 7 的确定性扰动、830→852→828→850）：

| 判定 | 跳变次数 | 列数序列 |
|---|---:|---|
| 无滞回（每采样套公式） | **3** | `2 3 3 3 2 2 2 2 3 3` |
| 有滞回（nextColumnCount） | **0** | `2 2 2 2 2 2 2 2 2 2` |

`settle`/`maxWait` 兜底：连续拖拽不停时最多等 `MAX_WAIT_MS = 2 × 100 ms`，
不会永远挂着；`columnThresholds(n)` 给出任意列数的进入/退出阈值。

### 2.3 结论 3：状态的存放位置

筛选条件不能存在页面组件里——转屏重建会把它一起销毁。状态归一个**页面之外
的 filter store**（`createFilterStore`），作用域由「是否需要跨会话保留」定：

- **不跨会话 → `sessionStorage`**：转屏、页面重建、WebView 页面重载都保留，
  冷启动（新会话）清空。这是默认（`chooseStorageScope()`）。
- **需要跨会话 → `localStorage`**。
- 内存态不作为默认：`createMemoryStorage` 在页面重建时是新的 Map，读不回来
  （测试 `内存作用域模拟不了跨页面保留` 明确演示）。

写入用 `stableStringify`（键排序、undefined→null、数组保序），同一份条件
序列化两次逐字节一致；损坏的 JSON 不抛错、标记 `corrupt`；`update` 合并而非
覆盖。`node` 里无 Web Storage，浏览器传 `sessionStorage`/`localStorage`，
Node/测试传 `createMemoryStorage`；非内存作用域漏传 storage 时降级为内存并
标记 `degraded`，不静默假装持久化。

## 3. 确定性

- 所有判定是纯函数，无随机、无时钟；事件接口只接受显式时间戳，乱序回调
  （`at` 小于上一次）直接丢弃。
- `replaySizeSequence` 对同一串尺寸变化重放两次：`counts`、`finalCount`、
  `transitions` 逐字段相同。测试与 bench 都校验。
- 固定设备序列重放：`1 → 2 → 2 → 1 → 2 → 4 → 2 → 5`（390→844→834→507→760→1194→
  640→1440），两次结果完全一致。

## 4. 落地用法

```js
import {
  createResponsiveColumns, attachSizeListeners, readContainerWidth,
  createFilterStore, chooseStorageScope,
} from './orientation/src/responsive.mjs';

const grid = createResponsiveColumns({ readWidth: () => readContainerWidth(el) });
grid.attach(); // 首帧前同步量一次
const detach = attachSizeListeners(window, ({ type }) => {
  grid.observe({ width: readContainerWidth(el), at: performance.now(), type });
  requestAnimationFrame(() => grid.flush(performance.now()));
});
// onChange → 按 grid.count 重建列；卸载时 detach()、grid.detach()

const filters = createFilterStore({
  scope: chooseStorageScope({ crossSession: false }),
  storage: sessionStorage,
});
filters.load(); // 转屏重建后照样在
```
