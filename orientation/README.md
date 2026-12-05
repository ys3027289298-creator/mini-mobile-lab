# orientation

横竖屏判定、切换前校验、布局断点，以及**响应式列表列数**：尺寸监听、
双阈值滞回、页面外的筛选状态。

## 自检

```bash
node --test                                  # 仓库全部模块
node --test orientation/test/                # 仅本模块
node orientation/bench/responsive-report.mjs # 三结论可复现报告 + 末尾断言（退出码 0）
```

## 三个数（带 ±20% 容差）

| # | 结论 | 取值 | 来源 | ±20% 带 |
|---|---|---:|---|---|
| 1 | 监听维度：判定量 = 容器实际宽度，单列最小宽度 | **280 px** | `MIN_COLUMN_WIDTH_PX`；容器宽度除以它取整得列数 | [224, 336] |
| 2 | 滞回区间：进入/退出阈值之差 | **40 px** | 常见拖拽速度 400 px/s × 沉降间隔 100 ms | [32, 48] |
| 3 | 状态存放：筛选条件的作用域 | **session**（不跨会话）/ **local**（跨会话） | `chooseStorageScope({ crossSession })` | 作用域二选一，无连续量 |

三个数都不是拍出来的：`src/layout-scenario.mjs` 在模块加载时用固定设备尺寸
序列与确定性边界拖拽模拟导出 `CONCLUSIONS`，测试与 `bench/responsive-report.mjs`
同时钉住公式值、容差带与重放确定性。

## 1. 监听维度：尺寸 + 方向都挂，算列数只看容器宽度

原实现只监听 `orientationchange`。分屏模式下窗口宽度变了、方向没变，
这个事件不触发，列表就停在竖屏时的列数，右边空出一大块。

修法：

1. **两个事件都挂**（`SIZE_EVENT_TYPES`：`resize`、`orientationchange`，外加
   `visibilitychange`，回前台补一次后台期间丢掉的尺寸变化）。
2. **判定量是容器的实际宽度**（`readContainerWidth`：`getBoundingClientRect().width`
   优先，`clientWidth` 兜底）。不能拿 `window.innerWidth`——分屏时窗口宽度不是列表
   容器宽度。量不到就返回 0 并按 1 列兜底，不猜。
3. **列数公式**（题面给的式子）：

   ```
   columns = max(1, floor(containerWidth / minColumnWidthPx))
   ```

   280 px 的依据：Material 自适应栅格小图块基线 280dp；再窄正文卡片开始折行。
   `bench` 的平台对照里 390px 手机两列固定布局列宽只有 189px（挤），1 列 390px
   正常；1194px 平板横屏两列固定布局右侧空 222px，自适应 4 列刚好。

事件驱动部分（`createResponsiveColumns`）：

- **启动时同步量一次**（`attach(width)`），首帧前就有列数，不先按旧值渲染再跳；
- 之后的尺寸事件**只合并、不逐条提交**：沉降间隔 `SETTLE_INTERVAL_MS = 100 ms`
  内的多次回调合并为最后一次宽度；连续拖拽不停时 `MAX_WAIT_MS = 200 ms` 兜底，
  保证不会永远不重排；
- 事件到达时**现量宽度**，不缓存挂载时的宽度（反例：只在挂载时算一次，平板
  开分屏后列表永远是初始列数——`createMountOnlyLayout` 保留了这条反例供对照）。

## 2. 滞回区间：进入阈值宽、退出阈值窄

只按宽度算之后，窗口在两列/三列的边界附近来回拖，列数来回跳。断点要滞回：

```
H = 常见拖拽速度 × 沉降间隔 = 400 px/s × 0.1 s = 40 px
```

- **两列 → 三列**：宽度要 ≥ `3·280 + H/2` = **860**
- **三列 → 两列**：宽度要 < `3·280 − H/2` = **820**

`[820, 860)` 是两态都稳定的滞回带。40 px 的依据：拖拽速度取 250–600 px/s 的
中位 400 px/s，沉降间隔是事件合并的 100 ms；拖到边界时指针在一个停顿里的游走
幅度约等于 `400 × 0.1 = 40 px`，滞回带要盖住这段游走。`nextColumnCount` 的实现：

```
up   = floor((width − H/2) / min)   // 变宽时能升到的列数
down = floor((width + H/2) / min)   // 变窄时能降到的最低列数
current < up   → count = up
current > down → count = down
否则保持
```

跨度大时一次到位（转屏 1→5 列不会逐档停）。确定性边界拖拽模拟（`simulateBoundaryDrag`，
400 px/s、每 16 ms 采样、4px 确定性扰动、830→852→828→850）对比：

| | 跳变次数 | 列数序列 |
|---|---:|---|
| 无滞回（每次采样直接套公式） | **3** | `2 3 3 3 2 2 2 2 3 3` |
| 有滞回（`nextColumnCount`） | **0** | `2 2 2 2 2 2 2 2 2 2` |

并保留了 `open` 的 `columnThresholds()` 供任意列数查阈值。

## 3. 状态存放：页面之外的 store，作用域按「是否跨会话保留」定

转屏后列表重建、筛选条件丢了——根因是筛选条件存在页面组件里，组件跟着
布局重建一起销毁。修法：

- 状态归属一个**页面之外的 filter store**（`createFilterStore`），页面重建时
  `load()` 回来，转屏不丢；
- 作用域由「是否需要跨会话保留」定（`chooseStorageScope`）：
  - **不跨会话 → `sessionStorage`**：转屏、页面重建、WebView 页面重载都还在，
    冷启动（新会话）清空；
  - **需要跨会话 → `localStorage`**。
- 内存态扛不住页面重载（`createMemoryStorage` 模拟「重建 = 新 Map」，测试里
  明确演示它读不回来），所以不作为默认；
- 写入用 `stableStringify`（键排序、undefined→null），同一份筛选条件序列化
  两次逐字节一致，读到什么写回什么，不做二次转换。

`node` 里没有 Web Storage：浏览器传 `sessionStorage`/`localStorage`，Node/测试
传 `createMemoryStorage`；非内存作用域漏传 storage 时降级为内存并标记
`degraded`，不静默假装持久化。

## 两种对照布局

- **固定的列数**：任何宽度都同一个列数——窄屏挤（390px 下两列只剩 189px），
  宽屏右侧空一大块（1440px 下固定两列右边空 468px）。
- **按宽度自适应的网格**：列数随容器宽度取整，列宽落在 [min, max] 内；
  这是我们选的方案，代价是每次尺寸变化要重排，收益是列宽始终可读。
- 反例：**只在挂载时算一次列数**（`createMountOnlyLayout`），分屏后永远初始列数。

## 确定性

所有计算都是纯函数，无随机、无时钟；事件驱动接口只接受显式时间戳，乱序回调
（`at` 小于上一次）直接丢弃。`replaySizeSequence` 对同一串尺寸变化重放两次，
`counts`、`finalCount`、`transitions` 逐字段相同（测试与 bench 都校验）。

## API

```js
import {
  MIN_COLUMN_WIDTH_PX, HYSTERESIS_PX, SIZE_EVENT_TYPES,
  columnsForWidth, columnThresholds, nextColumnCount,
  readContainerWidth, attachSizeListeners,
  createResponsiveColumns, replaySizeSequence,
  createFilterStore, chooseStorageScope, createMemoryStorage, stableStringify,
  compareLayouts, createMountOnlyLayout,
} from './src/responsive.mjs';
```

```js
// 列表页挂载
const grid = createResponsiveColumns({ readWidth: () => readContainerWidth(el) });
grid.attach();                       // 首帧前同步量一次
const detach = attachSizeListeners(window, (evt) => {
  grid.observe({ width: readContainerWidth(el), at: performance.now(), type: evt.type });
  requestAnimationFrame(() => grid.flush(performance.now())); // 或定时器
});
// onChange 回调里按 grid.count 重排列数；卸载时 detach() + grid.detach()

// 筛选条件（页面之外）
const filters = createFilterStore({ scope: chooseStorageScope({ crossSession: false }), storage: sessionStorage });
const saved = filters.load();        // 页面重建后照样读得到
filters.update({ sortBy: 'price' }); // 合并写入
```

## 既有能力

`src/orientation.mjs` 原有的 `detect` / `allowRotate` / `breakpoint` /
`createDebounce` 保持原行为不变。
