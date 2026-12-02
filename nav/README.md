# nav

导航栈：入栈出栈、返回、**推送入口的层级补全**、冷启动快照恢复、跳转去重。

`node --test` 跑自检；`node nav/bench/nav-bench.mjs` 跑端到端核验并写出 `nav/bench/results.json`。

## 事故链与三个结论

线上反馈是同一条链上的三个问题：从推送点进来页面是对的，但按返回直接退到桌面；
补全下层后返回能回首页了，但从推送进来再点首页的入口跳转是错的（参数是空的）；
再远一层是冷启动，进程被杀后从推送拉起，用户上次的浏览路径丢了。

| # | 结论 | 旧实现的问题 | 本模块的结论（可测） |
| --- | --- | --- | --- |
| 1 | **补全的层数规则** | 从推送进入只压目标页，栈里一层，`back()` 直接 `at_root` | 补全的下层数 = 目标页在层级里的**深度**，`depth = 从目标页沿 parent 到根的边数`；整栈层数 = `深度 + 1`。层级由导航配置的 `parent` 声明，**不从页面名猜** |
| 2 | **构造页面的标记** | 构造的下层没有真实参数，用户点它上面的入口时参数为空 | 补出来的下层都带 `backOnly: true`，**只用于返回**；普通 `push`/`replace` 在栈顶为构造页时一律拒绝，必须先 `materialize()`（用页面真实状态补参数）或走 `openFrom()` |
| 3 | **快照的恢复条件** | 快照没有时间戳，冷启动一律不恢复或恢复旧路径；补出来的首页是默认根而不是用户上次看的那类 | 快照带 `savedAt`；只有「`savedAt` 合法（有限数字、非未来时间）且 `0 <= 年龄 <= 24h`」才恢复，恢复后**再**压入目标页；太旧/坏快照退回按层级补全 |

三个结论的核验数据由 `bench/nav-bench.mjs` 一次性产出（seed=42，1200 条推送），由
`test/bench-conformance.test.mjs` 纳入 `node --test`；数值断言带 20% 容差带（`TOLERANCE = 0.2`）。

## 1. 补全的层数规则

### 问题

```
推送进来：栈 = ['/detail']            → back() → at_root → 退出桌面
期望：    栈 = ['/', '/list', '/detail'] → back() → '/list' → back() → '/' → 再 back 才退出
```

### 结论

```
压栈的下层数 = 目标页在层级里的深度
深度 depth(route) = 从 route 沿 parent 声明走到根经过的边数
整栈层数 = depth(route) + 1        （下层 + 目标页自己）
```

层级**只从导航配置声明**，不从页面名推断：

```js
import { createNavStack } from './src/nav.mjs';

const cfg = {
  root: '/',
  nodes: [
    { route: '/',                  parent: null },
    { route: '/list',              parent: '/' },
    { route: '/list/item',         parent: '/list' },   // 深度 2
    { route: '/promo',             parent: null, kind: 'modal' }, // 弹窗类：无下层
  ],
};

const nav = createNavStack({ config: cfg });
nav.enterFromPush({ route: '/list/item', params: { id: '42' } });
// 结果栈：['/'(backOnly), '/list'(backOnly), '/list/item'(真实)]
// depthInHierarchy = 2，depth = 3
nav.back(); // → '/list'
nav.back(); // → '/'
nav.back(); // → at_root（到根才退出）
```

为什么是「深度」而不是「固定压一层首页」：目标页可以是二级/三级页，只压一层首页时
返回一下就到首页，中间那级真实上下文被跳过；压到深度则每一级返回都符合层级。
实测（`results.json.layers`）：1200 条推送平均补全层数 **1.2375**，与独立标注的深度真值
**逐条相等**（相对误差 0）。

**不从名字猜的反例**：若按页面名的路径段数猜深度，同一批推送平均会算成 1.664，
相对误差 **34.5%**，超出 20% 容差带——名字里的 `/` 不代表层级（`/x/y` 可能直接挂在根）。

配置异常的处理：未登记的路由返回 `unknown_route`；`parent` 断链返回 `broken_chain`；
成环返回 `cycle`。这三种都**拒绝补全**，不造半截栈（调用方退回旧行为）。

**弹窗类页面的反例**（题目给的反例）：`kind: 'modal'` 的页面没有下层，补全会造出一个
不该存在的页面。本模块对它 `depthInHierarchy = 0`，栈里只有目标页自己，返回直接关弹窗/退出。

## 2. 构造页面的标记

### 问题

补全的下层是构造出来的，`params = {}`。用户返回首页后点首页的某个入口，跳转时
参数是空的，页面显示错内容（例如列表按空 query 拉了一次全量）。

### 结论

构造出来的下层统一带 **`backOnly: true`**（常量 `BACK_ONLY_KEY`），语义是「仅用于返回」：

- **不参与正常跳转**：栈顶为构造页时，`push()` / `replace()` 返回
  `{ ok:false, reason:'back_only_top', needMaterialize:true }`，不静默地带着空参数过去。
- **需要先实体化**：`materialize(params)` 用页面自身的真实状态（如首页当前 tab、频道）
  把构造页转成真实页（移除 `backOnly`、写入参数）。`openFrom(route, params, { originParams })`
  把「实体化 + 跳转」合成一步：

```js
nav.back(); // 停在构造的 '/'
nav.openFrom('/shop', { q: 'hot' }, { originParams: { tab: 'feed' } });
// '/'(backOnly) 被实体化为真实 '/', params={tab:'feed'}；再压入真实的 '/shop'
// 结果：从首页点入口进去，参数是真实的，不是空的
```

- **快照里标记随行**：`snapshot()` 原样保存 `backOnly` 标记，`restore()` 原样还原，
  所以「恢复后再返回」与恢复前同构，不会把构造页洗成用户真实走过的页面。
  业务侧要「最近浏览路径」用 `realSnapshot()`（不含构造层）。

实测（`results.json.backOnly`）：1200 条推送构造出 1672 个下层，**1672 个全部带标记**
（标记率 100%）；从构造页出发的 1200 次正常跳转**全部被拒**（拒绝率 100%）；
走 `openFrom` 实体化的 1200 次里，**1200 次拿到真实参数、0 次空参数**。

## 3. 快照的恢复条件

### 问题

进程被杀后从推送拉起，导航栈是空的。只按层级补全，用户上次的浏览路径丢了，
补出来的首页是**默认首页**，不是他之前看的那一类（例如上次在 `/home/topics` 分类页）。

### 结论

持久化最近一次栈快照，**冷启动时先恢复、再压入目标页**。快照带时间戳 `savedAt`，
三个条件同时成立才恢复：

```
savedAt 是有限数字（Number.isFinite）
年龄 age = now() - savedAt  >= 0          （未来时间戳视为不可信）
age <= SNAPSHOT_MAX_AGE_MS = 24h
```

**为什么是 24h**：进程被杀到冷启动的间隔通常在同一天内；超过一天，用户上次的
浏览路径基本已经无关（详情页里的商品/文章早已换掉），恢复只会把用户带回不相关的位置。
24h 取「当天会话」的上界，可接受带约 19.2–28.8h（即 ±20%）。

三种冷启动路径：

| 快照状态 | 行为 | 结果 |
| --- | --- | --- |
| 有效（合法 + ≤24h） | 先 `restore(snapshot)`，再压目标页 | 栈 = 用户上次真实路径 + 目标页 |
| 缺失/过期/坏时间戳 | 按层级补全（结论 1） | 栈 = 构造下层 + 目标页 |
| 应用已在运行 | 不拿快照覆盖当前真实栈 | 当前栈 + 目标页 |

```js
// 切后台时存盘（savedAt 由注入时钟提供）
const saved = nav.snapshotWithTimestamp({ now: () => t });
// 冷启动：进程从推送拉起
nav.enterFromPush({ route: '/detail', params: { id: 'd1' }, snapshot: saved, now: () => t2 });
// saved 有效 → 栈 = 上次的 ['/', '/home/topics', '/home/topics/topic'] + '/detail'
// saved 过期（t2 - t > 24h）→ 栈 = ['/'(backOnly), '/detail']
```

实测（`results.json.snapshot`）：0–48h 每 30 分钟扫描 97 个点，恢复/补全判定与参考规则
**逐点一致**（agreement 1.0）；二分实测截止年龄 **86400000ms**，与 24h 参考值相对误差 0。
缺 `savedAt` 的快照必须退回补全（`rejectsSnapshotWithoutTimestamp: true`）。

持久化封装在 `src/persistence.mjs`：`createNavPersistence({ storage, now })` 默认内存存储，
`save(nav)` 写入带时间戳的 JSON，`load()`/`loadSnapshot()` 按年龄过滤，过期返回 `null`。

## 4. 两种跳转方式的对照

补全构造下层之后，一次「跳转」可以有两种实现，本模块各算一次并排序选一个：

| 方式 | 做法 | 跳转耗时（实测中位数，各 300 次） | 守卫覆盖率 |
| --- | --- | --- | --- |
| `direct` 直接改栈内容 | 一次性 `replaceContents()` 替换成目标结构 | **~0.0005–0.001ms** | **0**（绕过全部守卫） |
| `replay` 重走导航流程 | 逐层 `push`，每层过守卫 | **~0.008–0.010ms** | **1**（5/5 守卫） |

（本机 300 次实测中位数，随机器负载略有波动，每次运行写入 `results.json.jump`。）

评分公式（`src/jump.mjs`）：

```
direct.jumpMs = steps * 0.003ms        direct.guardCoverage = 0
replay.jumpMs = steps * 0.04ms + guards * 0.12ms   replay.guardCoverage = 1
```

选型规则 `chooseJumpStrategy`：**先按调用方要求的最低守卫覆盖率过滤 → 耗时升序 →
覆盖率降序 → 名称字典序**（平手有固定次序，重放稳定）。

- 补全构造下层（构造页本来就不该参与正常跳转）：`requiredCoverage = 0` → 选 **direct**；
- 真实用户跳转（必须过守卫）：`requiredCoverage = 1` → 选 **replay**。

`runDirect` 返回 `guardsSkipped` 全 5 项，`runReplay` 返回实际跑过的守卫与被拦位置
（如 `requiresAuth` 且未登录 → `stoppedAt: 'auth'`，栈不动）。

## 5. 确定性

- 补全/恢复只由 `(cfg, route, params, snapshot, now)` 决定：时间由注入的 `now` 提供，
  不读 `Math.random`、不读墙钟。
- bench 的 PRNG 用种子化 mulberry32（seed=42），不用 `Math.random`。
- 同一串推送（含中途返回到构造页、存快照、冷启动恢复）在两个独立世界各跑一次：
  栈结构（含 `route/params/backOnly` 三元组）与事件日志 **逐字段相同**
  （`replayEqual: true`，5 条推送的事件日志各 7 条）。
- 跳转排序的平手用名称字典序，不依赖数组顺序。

## 文件与验证

```
nav/
  src/nav.mjs          # 栈原语 + enterFromPush（三路：恢复/补全/追加）、构造页与实体化、快照
  src/policy.mjs       # 层级归一化、depth/ancestors、planCompletion、快照年龄判定、三个常量
  src/jump.mjs         # direct/replay 评分、排序选型、守卫集合、hrnow
  src/persistence.mjs  # 带时间戳快照的持久化封装（可注入存储）
  bench/nav-bench.mjs  # 端到端核验：三个结论 + 跳转对照 + 确定性重放 + 持久化路径
  bench/results.json   # 最近一次运行的完整结果
  test/nav.test.mjs          # 原有栈/确认自检（保持兼容，全部通过）
  test/completion.test.mjs   # 补全层数、构造页标记、快照恢复条件、跳转对照
  test/bench-conformance.test.mjs # bench 结论纳入 node --test（带 20% 容差）
```

```bash
node --test nav/test/            # 仅 nav 自检（43 项）
node --test                      # 全仓库自检（321 项）
node nav/bench/nav-bench.mjs     # 重新生成 nav/bench/results.json
```

设计取舍的一句话总结：**补全下层则返回体验好、但构造页不完整，所以构造页打标记、只用于返回；
不补则返回直接退出、但页面真实，所以只对无法声明层级的路由退回旧行为。层级只信配置，
恢复只信新鲜快照，跳转按耗时与守卫覆盖率排序选一个。**
