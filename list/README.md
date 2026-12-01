# list

长列表基础能力：视口范围、滚动位置保存/恢复、复用池。

`node --test` 跑自检。

## 滚动位置保存 / 恢复

从列表进详情再返回，列表跳回顶部。根因不是「没保存滚动偏移」，而是
**偏移不是内容的稳定身份**：返回时列表往往已经刷新（新消息、删除、图片
撑高行高），同一个偏移对应的项会变，用户看到的是错位的内容。

两种朴素做法各有硬伤：

- **只存偏移**：省事，但数据一变就错位；倒序列表（新消息在最上面）插一项，
  下面所有内容整体下移，偏移还停在原处，看到的是别的消息。
- **保持列表实例不销毁**：不丢位置，但内存占用高，长列表尤其明显，
  且数据刷新仍得重新对位。
- **折中（本模块）**：存「视口顶端那一项的主键 + 进入该项内部的像素」
  （锚点 + correction）。按主键重新定位，插入/删除锚点上方的内容都不影响。

### 三个关键数

1. **保存方式：主键 + correction，默认按错位距离择优**
   `capturePosition` 同时记下三样：`anchor.key`（视口顶端所在项的 key）、
   `anchor.correction`（进入该项内部多少像素，`0 <= correction < 锚点高`）、
   `offset`（旧偏移，兜底）。恢复时三种候选各算一次错位距离：

   | 候选 | scrollTop | 错位（锚点存活时） |
   | --- | --- | --- |
   | `offset` | 旧偏移 | 锚点上方内容的总高度变化 |
   | `anchor` | 新布局里锚点的 top | `correction` |
   | `anchor+correction` | 锚点 top + correction | 0 |

   `restorePosition` 默认 `strategy: 'auto'`：按 `(错位距离, 固定优先级)` 排序取最小。
   因为 `anchor+correction` 在数据没变时与旧偏移**恰好相等**（误差 0，也仍然是
   同一偏移），所以它会稳定胜出；只有调用方显式 `strategy: 'offset'` 时才退回裸偏移。
   多存一个 `correction` 字段的代价是要多算一次位置，收益是行高不固定时仍准确。

   仿真（`node list/bench/restore-sim.mjs`，5000 次随机：上方插入/追加/删除/
   连续删除/行高撑大、固定与变化行高、正序与倒序，seed 固定）的实测均值：

   | 策略 | 平均错位 | 完全没变 |
   | --- | --- | --- |
   | 裸偏移 `offset` | 387px | 31.8% |
   | 主键 `anchor`（丢 correction） | 36px | 1.6% |
   | 主键 + correction | **1px** | **97.8%** |

   倒序列表 + 顶部插入（436 例）：裸偏移平均错位 365px、零准确；主键 +
   correction 全部零错位。行高变化一组（2971 例）裸偏移 410px，
   主键 + correction 1px —— 行高不固定时 correction 的必要性主要体现在这里。

2. **刷新后的定位规则：按 key 重查，key 不在才走删除分支**
   刷新后的布局先整体量一遍（`measureItems`：top/高度/key→index），锚点的
   key 在就按新 top 定位；`key` 重复时取第一次出现，保证同一份数据结果唯一。
   内容变短时 `scrollTop` 夹到 `[0, totalHeight - viewportHeight]`，不会停在空白处。
   两种保存方式对照的判据就是上表的错位距离：谁小用谁，距离相同时按
   `offset → anchor+correction → anchor` 的固定顺序，不依赖任何随机或时钟。

3. **删除项的处理：20% 边界 + 滚动方向 + 一屏邻居窗口**
   锚点被删时由「该项在列表中的位置」定邻居方向（`pickNeighborDirection`）：

   - 原位置在列表前 20%（`EDGE_FRACTION = 0.2`）：取**后一项**，用户还在
     往下读，看到下文更连贯；
   - 原位置在后 20%：取**前一项**，回到底部用户是在找上文；
   - 中间：按保存时的滚动方向（`direction`：`down/1` 往后，`up/-1` 往前）；
     没有方向（用户没滚过）时按离中线远近定，保证确定性。

   边界取 20% 而不是固定的「前一项 / 后一项」：靠近两端时另一个方向已经是
   空白或用户不太可能读的内容；20% 是一屏上下文的经验值，可在
   `pickNeighborDirection` 的 `edgeFraction` 调整（归一到 `[0, 0.5]`）。
   直接邻居也被删时，沿 `capturePosition` 记下的**一屏邻居 key**
   （`neighborKeysBefore/After`，最多 `NEIGHBOR_WINDOW_MAX = 64` 项）向外找；
   首选方向的窗口都没有才换另一个方向；整段都被删才退回旧 index 夹到当前列表。
   状态只跟视口内项数有关，不随列表长度增长。

### 确定性

- 所有结果只由 `(saved, items)` 决定：不读墙钟、无随机；候选排序的平手也
  用固定优先级。同一串「保存 → 恢复 → 再保存 → 再恢复」重放两次，
  返回值逐字段相同（测试与 bench 的 `deterministic` 字段都校验这一点）。
- `capturePosition` 不修改输入数组；`measureItems` 只读。

### API

```js
import { capturePosition, restorePosition, restoreCandidates } from './src/list.mjs';

const saved = capturePosition(items, {
  scrollTop, viewportHeight,          // 离开时的滚动位置与视口
  keyOf: (it) => it.id,               // 默认 key ?? id ?? _key，原始值自身即 key
  heightOf: (it) => it.h,             // 省略时用 itemHeight 固定行高
  direction: 'down',                  // 最近一次滚动方向：'down'/'up'/1/-1/0
});

const r = restorePosition(saved, freshItems, { keyOf, heightOf, viewportHeight });
// r = { scrollTop, via, key, direction, deleted, error, candidates }
// via: 'offset' | 'anchor' | 'anchor+correction' | 'neighbor-next'
//      | 'neighbor-prev' | 'index' | 'top'
// deleted: 锚点是否已被删除；error: 所选候选的错位距离（像素）
// candidates: 三个候选各自的 { strategy, scrollTop, error }，按错位距离排序

// 只想要候选表、不想直接选定：
const ranked = restoreCandidates(saved, freshItems, { keyOf, heightOf, viewportHeight });
```

### 其余导出（原有能力，行为不变）

- `visibleRange({ itemHeight, viewportHeight, scrollTop, overscan, total })`：视口/overscan 索引范围。
- `restoreOffset(saved, { itemHeight, total })`：仅按偏移恢复并夹取；新代码应优先用 `restorePosition`。
- `createReusePool({ capacity })`：按 key 复用实例、LRU 淘汰。
- 配套纯函数：`measureItems` / `defaultKeyOf` / `defaultHeightOf` /
  `normalizeDirection` / `pickNeighborDirection`。
