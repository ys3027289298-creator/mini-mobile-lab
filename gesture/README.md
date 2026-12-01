# gesture

移动端手势识别：点击/长按/滑动/双指缩放，以及**左滑删除专用的触摸采样、方向仲裁与阈值标定**。

- 自检：`node --test`（或仓库根目录 `npm test`）
- 重新标定两个常数：`npm run calibrate:direction`（确定性，重复运行产物逐字节一致）
- 三坑端到端重放演示：`npm run replay:swipe`

## 左滑删除的两个标定常数

| 常数 | 值 | 含义 |
| --- | --- | --- |
| 判定比值 `R*` | **0.904** | `q = |dx| / |dy|`，`q >= R*` 判横向（左滑），否则判纵向（列表滚动） |
| 最小位移 `D*` | **19 px** | 终点总行程 `hypot(dx,dy) < D*` 时不锁方向，继续采样/放行滚动 |

常数由 `src/gesture.mjs` 模块加载时用固定种子标定得到，与 `src/direction-calibration.json`
（标定证据）同源；完整曲线与留出验证在 `bench/calibration-results.json`。
测试 `test/direction.test.mjs` 锁定「导出常量 == JSON 常数」与全部行为。

### 阈值怎么定出来的（不是拍一个数）

1. 用固定种子的确定性 PRNG 生成三类手势样本，各覆盖矮项 `H=48`、常规项 `H=96`、
   高项 `H=240` 三个项高层，每层每类 1000 条：
   - 真横向滑动：主行程 60–150px，轨迹相对水平轴偏角 `N(0,22°)`；
   - 真纵向滚动：主行程 90–260px，相对竖直轴偏角 `N(0,18°)`（带横向漂移）；
   - 无意图抖动：两轴 `N(0,5px)` 的触碰/采样噪声。
2. 在比值网格 `R ∈ [0.5, 2.5]`（步长 0.01）上画两条经验误判率曲线：
   - `horizontalMisjudgment(R)`：真横向却 `q < R` 被判纵向的比例；
   - `verticalMisjudgment(R)`：真纵向却 `q >= R` 被判横向的比例（即和滚动冲突的误判）。
   前者随 R 单调上升、后者单调下降，**交叉点**相邻网格间线性插值得到 `R*=0.904`，
   交叉处两条误判率均约 2.44%；换种子的留出总体上横向误判 2.83%、纵向误判 1.73%。
3. 误判率的经验上界估为 `1/N`：本次每总体 3000、合计 6000 个手势样本，
   `1/N ≈ 1.7e-4`，低于目标上界 0.01（`misjudgmentUpperBound(n)`）。
4. 最小位移 `D*` 取抖动总体行程的 `1 - 1/N` 分位向上取整（≈19px）：
   以「误触发上界 ≈ 1/N」为目标把无意图抖动挡在方向锁之外，实测抖动误触发 0.033%。
5. **按项高归一**：标定与判定都先把位移换算成项高单位 `(nx,ny)=(dx/H,dy/H)`。
   比值对均匀缩放不变，所以同一条斜向手势在矮项/高项上判定一致；三个项高层
   各自的交叉点为 0.930 / 0.877 / 0.930，极差仅 0.053。最小位移是触摸采样的
   物理行程下限（px），不随项高缩放——否则高项会把正常斜滑误放给纵向滚动
   （题目给出的反例）。

> 20% 误差口径：标定算法与数据固定后，`calibrateDirection()` 重复运行结果完全相同；
> 更换随机种子/模型参数时应重跑标定并更新 JSON 与导出常量，测试会校验二者一致。

## 三个坑在本模块的对应实现

1. **与垂直滚动冲突 / 斜着滑被判成滚动**：`arbitrateAxis()` 用标定比值做轴判；
   `createTouchGesture()` 在移动样本超过 `D*` 后做**一次性方向锁**，锁定后
   不再翻转，移动快照的 `axis` 从 `pending` 变为 `horizontal`/`vertical`。
   纵向锁定时上层（`list` 控制器）放行列表原生滚动。
2. **快速滑动抬起点失真 / 采样率不够**：`resolveGestureEndpoints()` 把终点定为
   **最后一个 `move` 样本**，只有全程没有 move 才回退 `up`；速度 `estimateVelocity()`
   也只取最后至多 3 个 move。`classifyGestureEvents(events)` 是事件序列的纯函数，
   同一序列重放任意次结果逐字段一致。
3. **列表刷新删掉正在拖的项**：本模块只做无状态判定；按 key 重查在
   `../list/src/list.mjs` 的 `createSwipeDeleteList` 中实现（控制器只持有 key）。

## API

```js
import {
  createRecognizer,        // 原有：点击/长按/简单滑动（保持原行为）
  pinchScale,              // 原有：双指缩放倍率
  classifyGestureEvents,   // 纯函数：事件序列 -> { type:'swipe'|'scroll'|'none'|'cancel',
                           //   axis, dir, dx, dy, ratio, velocity, terminal, usedLastMove, ... }
  createTouchGesture,      // 有状态跟踪器：down(x,y,t)/move(x,y,t)/up(x,y,t)/cancel()/snapshot()
  arbitrateAxis,           // 纯几何仲裁：{ dx, dy, itemHeight, ratioThreshold, minDistance }
  axisRatio,               // |dx|/|dy|，dy=0 且 dx!=0 时为 Infinity
  calibrateDirection,      // 确定性标定，返回常数 + 两条曲线 + 交叉点 + 分层/留出证据
  misjudgmentUpperBound,    // n => 1/n
  mulberry32,              // 确定性 PRNG
  CALIBRATED_RATIO_THRESHOLD, // 0.904
  CALIBRATED_MIN_DISPLACEMENT, // 19
  DIRECTION_CALIBRATION,   // 模块加载时的完整标定结果
} from './src/gesture.mjs';
```

事件对象支持 `{ type:'down'|'move'|'up'|'cancel', x, y, t }`，
也兼容 DOM 风格 `touchstart/touchmove/touchend/touchcancel`。

### 重放示例

```js
const events = [
  { type: 'down', x: 100, y: 100, t: 0 },
  { type: 'move', x: 70, y: 132, t: 20 },
  { type: 'move', x: 52, y: 150, t: 40 },   // 最后一个 move 是判定终点
  { type: 'up',   x: 52, y: 150, t: 60 },
];
classifyGestureEvents(events);
// => { type:'swipe', axis:'horizontal', dir:'left', ratio:0.96, dx:-48, dy:50,
//      usedLastMove:true, velocity:{ vx:..., vy:... }, ... }
```

`bench/calibrate-direction.mjs` 生成 `src/direction-calibration.json` 与
`bench/calibration-results.json`；`bench/replay-swipe.mjs` 是三坑场景的可执行断言演示。
