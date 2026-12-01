# list

长列表基础能力（视口范围、滚动位置恢复、复用池）与**左滑删除控制器**。

- 自检：`node --test`（仓库根目录 `npm test`，含 `test/list.test.mjs` 与 `test/swipe-delete.test.mjs`）
- 方向阈值标定见 `../gesture/README.md`（判定比值 `R*=0.904`、最小位移 `D*=19px`）
- 三坑端到端演示：`npm run replay:swipe`（在仓库根目录）

## 左滑删除 `createSwipeDeleteList(options)`

框架无关的触摸驱动控制器：调用方把 DOM `touchstart/move/end`（或 Pointer/Mouse）
坐标转成 `(x, y, t)` 喂给 `down(key,x,y,t)` / `move(x,y,t)` / `up(x,y,t)`，
控制器负责方向仲裁（复用 `gesture` 的标定比值与一次性方向锁）、行偏移映射、
删除触发判定与刷新后的 key 重查。

```js
import { createSwipeDeleteList, attachRowTouch, removeItemByKey } from './src/list.mjs';

let data = [{ key: 'a', title: 'A' }, { key: 'b', title: 'B' }];

const list = createSwipeDeleteList({
  items: data,                 // 当前数据；刷新后调用 list.setItems(newData)
  keyOf: (it) => it.key,      // 默认 key ?? id ?? _key，原始值自身即 key
  itemHeight: 56,              // 标定归一用默认项高；高项可传 heightOf: (it) => it.h
  actionWidth: 88,             // 删除按钮露出宽度 px
  deleteTriggerRatio: 0.5,     // 拖过 actionWidth*0.5 触发删除
  flingVelocity: 0.55,         // 左甩速度阈值 px/ms（用最后 3 个 move 估）
  onDirectionLock: ({ key, axis, dir }) => {
    // axis==='horizontal' && dir==='left'：宿主应 preventDefault 并禁用列表滚动
    // axis==='vertical'：放行列表原生滚动
  },
  onDragState: ({ key, offset, phase, axis }) => {
    // 渲染对应行：translateX(offset)；
    // phase: pending（方向未定）| dragging（横向跟随）| yield-scroll（让给列表滚动）
    //        | settling（回弹）| delete-pending | removed（刷新中被移除）
  },
  onDelete: (key, item, ctx) => {
    // 第一个参数永远是稳定 key；item 是此刻按 key 从最新 items 重新查到的对象，
    // 刷新已移除时为 undefined。宿主按 key 过滤并 setItems（幂等）：
    data = removeItemByKey(data, key);
    list.setItems(data);
  },
  onItemMissing: ({ key, reason }) => {
    // 拖动中刷新把正在拖的 key 移除：控制器已自动收尾（offset 归零、活动手势清除），
    // 这里可做埋点/提示。
  },
});

// 方式一：自己接事件
list.down('a', x0, y0, t0);
list.move(x1, y1, t1);
list.up(x2, y2, t2);

// 方式二：直接绑定到行 DOM 元素（返回解绑函数；内部处理 touches/changedTouches
// 与横向锁定后的 preventDefault）
const detach = attachRowTouch(rowElement, list, 'a');
```

### 三个坑的处理约定

1. **与垂直滚动冲突**：方向由 `gesture.arbitrateAxis` 按标定比值 `R*=0.904` 仲裁，
   超过最小位移 `D*=19px` 后一次性锁存；锁纵向时 `move()` 返回
   `phase:'yield-scroll'`、`offset:0`，`onDirectionLock({axis:'vertical'})`
   通知宿主放行滚动；锁横向左滑时才按 `mapSwipeOffset`  1:1 跟随（超出
   `actionWidth` 带 0.35 阻尼、封顶 24px 过拖），并在 `touchmove` 上
   `preventDefault`。`test/swipe-delete.test.mjs` 中有同一斜向手势在默认标定
   （判横向）与旧规则 `ratioThreshold:1`（判纵向）下的对照用例。
2. **快速滑动抬起点失真**：控制器不直接使用 `up` 坐标做几何，判定终点是
   最后一个 `move` 样本（见 `gesture` 模块）；速度也只取最后 3 个 move。
   测试用「最后 move 在 (46,196)、up 点在 (-500,900)」的序列锁死该口径。
3. **刷新/移除导致回调拿到空**：控制器活动手势只存 `key`，不持有 item 引用；
   `up` 触发删除时用 `findItemByKey(currentItems, key)` 重新查找，
   `onDelete(key, item)` 的 `item` 永远是最新数据里的对象（可能是刷新后的新
   引用，也可能是 `undefined`）。若 `setItems` 发现活动 key 已不存在，立即
   取消手势、行状态置 `removed`、发 `onItemMissing`，此后 `up/move` 为安全
   no-op，不会对空引用回调。测试覆盖「同 key 新引用」「key 被移除」
   「回调内按 key 删除并刷新」三种时序。

### 其余导出（原有能力，行为不变）

- `visibleRange({ itemHeight, viewportHeight, scrollTop, overscan, total })`：视口/ overscan 索引范围。
- `restoreOffset(saved, { itemHeight, total })`：内容变短时把滚动位置夹回合法范围。
- `createReusePool({ capacity })`：按 key 复用实例、LRU 淘汰。
- `findItemByKey` / `removeItemByKey` / `defaultKeyOf` / `mapSwipeOffset` /
  `pointFromTouchEvent` / `attachRowTouch`：上述控制器的配套纯函数与 DOM 适配。
