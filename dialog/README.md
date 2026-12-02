# dialog

对话框：栈管理、**本地优先关闭**、状态恢复范围、**返回手势双路径**、焦点陷阱、
原生/自绘路线评分与确定性重放。`node --test` 跑自检；`node dialog/bench/run-dialog-bench.mjs`
跑端到端场景并写出 `dialog-results.json`。

## 事故链与三个结论

线上反馈是同一条链上的三个问题，本模块逐条落地为可测行为：

| # | 结论 | 旧实现的问题 | 本模块的结论（可测） |
| --- | --- | --- | --- |
| 1 | **关闭时机** | 点取消后 `await` 服务端「用户取消」响应，弱网不回就一直卡，只能杀进程 | 关闭是同步本地状态提交，`T_close = T_local_commit`，网络往返 `T_rtt` 在关闭之后异步发出；本地提交实测中位数 ~0.03ms、P99 < 1ms（300 样本），远在 100ms 感知阈值内 |
| 2 | **状态保存范围** | 保存的状态里含关闭前的 `dialogOpen=true`，系统销毁后台页后重建，框又弹回来；勾选框残留还会被当成「不再提示」已记住 | 持久化白名单只含 `prefs`（显式偏好）与 `nav`（导航栈）；`stack/drafts/notices/reports/outbox` 一律不入库，解析时再清洗一遍脏字段。重建后对话框深度为 0、草稿为空；显式 `dontAskAgain:true` 跨重建保留并抑制提醒 |
| 3 | **返回处理路径** | 只在页面里拦截返回；某些系统在对话框弹出时不把返回事件传给页面，页面直接退出、自绘框留在后台 | 同时接「页面收到返回」（`pageBack`）与「系统先关对话框」（`systemDismissed`）两条入口，汇入同一个幂等关闭；竞争迟到回调不重复上报。平台总线用两种 mode 复现两类系统，并复现旧单路径的「默认退出 + 框仍在」 |

三个结论的核验数据由 `src/scenario.mjs` 一次性产出，15 项 conformance 全部通过，
并被 `test/bench-conformance.test.mjs` 纳入 `node --test`；数值类断言带 20% 容差带
（`TOLERANCE = 0.2`）。同一串操作在两个独立世界重放两次，控制器快照与事件日志逐字段相同。

## 1. 关闭不该依赖网络

旧路径的错误形状是：

```js
// 旧：网络在关闭的关键路径上
async function onCancel() {
  await reportCancelToServer(); // 弱网下这个 Promise 可能几分钟不 settle
  dialog.close();               // 界面因此一直停在对话框
}
```

现在的 `createDialogController` 把「本地状态迁移」和「网络上报」彻底分开：

```js
import { createDialogController } from './src/controller.mjs';

const dialogs = createDialogController({
  report: (rec) => fetch('/api/task/cancel', { method: 'POST', body: JSON.stringify(rec) }),
  onToast: (notice) => showToast(notice.message), // 最终失败时的用户提示
  persistence,                                    // 可选：关闭后自动保存
});

dialogs.open({ id: 'cancel-task', modal: true, title: '取消下载？' });
// 取消按钮回调：同步函数，返回时框已经从状态里消失
const r = dialogs.cancel('cancel-task');
// r = { ok:true, closed:'cancel-task', depth:0, kind:'cancel', source:'cancel_button',
//       localMs:0.03, withinBudget:true, reportId:'close-1' }
```

- `cancel()` / `confirm()` / `close()` 都是**同步**提交：一次纯事件归约（`close` 事件），
  测量只包住这一步的 `hrnow()` 差值。
- 上报在返回之后经 Promise 链 fire-and-forget 启动，返回值里没有任何 Promise 可被
  UI `await`；测试用受控 deferred 证明：慢请求挂起期间 `depth===0`、报告状态为 `pending`。
- 上报失败按 `reportRetries` 重试；耗尽后记录进入 `outbox`、派发 `notice` 并调用
  `onToast`（「取消结果暂时没能同步到服务器，已保存在本机，网络恢复后会自动重试」）。
  网络恢复后 `await dialogs.flushOutbox()` 按序补发，队头失败即停。
- 即使注入的 `report` 同步抛错也会被接住，绝不影响关闭。

### 耗时式子与 100ms 分界

```
T_close = T_local_commit            // 关闭耗时 = 本地状态更新的耗时
T_rtt  不计入 T_close               // 网络往返属于关闭之后的异步上报
```

`PERCEIVED_FEEDBACK_MS = 100` 是「用户能感知的延迟阈值」：本地反馈（框消失）必须在
100ms 内发生。`closeDurationMs(localUpdateMs)` 恒等返回本地耗时；
`feedbackWithinBudget(ms)` 与结果里的 `withinBudget` 做这道判定（测试注入手动时钟
验证 5ms 通过、150ms 标记超预算）。本机 300 次同步提交的实测分位数（每次运行
写入 `bench/dialog-results.json`，数值随机器负载略有波动）：

```
median ≈ 0.01–0.25ms · p99 ≈ 0.5–1ms · max ≈ 1–5ms   （远小于 100ms，余量两个数量级）
```

这说明在纯状态层，「先给本地反馈」不需要异步 loading；阈值的作用是给未来更重的
本地提交（例如带动画编排/大量节点）设一条硬性预算线。

## 2. 状态保存的范围

`src/ui-state.mjs` 是唯一的状态模型，所有变更都是事件归约：

```js
{
  seq, stack,        // 对话框栈（瞬态）
  drafts,            // 每个打开中对话框的勾选草稿，如 { 'task-1': { dontAskAgain: true } }
  prefs,             // 显式长期偏好，如 { dontAskAgain: true }
  notices, reports, outbox,
}
```

持久化出口 `buildRestorePayload(state, { navSnapshot })` 是白名单：

| 进入载荷 | 不进入载荷 |
| --- | --- |
| `version`、`savedAt` | `stack`（对话框栈） |
| `prefs`（用户明确记住的偏好） | `seq` |
| `nav`（`nav.createNavStack().snapshot()` 的导航栈） | `drafts`（对话框内勾选/输入草稿） |
| | `notices`、`reports`、`outbox` |

两道时机保险，题目给的两个方案都做了：

1. **保存时机在关闭之后**：控制器每次成功 `close` 提交后立即调用 `persistence.save`
   （可关 `autoSave` 自行在 `onStop` 保存），此时栈已空。
2. **保存时排除瞬态对话框**：即使系统在对话框还开着时触发保存（内存压力下的
   `onStop`），白名单裁剪也保证 `dialogOpen/stack/drafts` 写不进去；
   `parseRestorePayload` 还会对旧数据/脏数据再清洗一次，混入的 `stack`、
   `dialogOpen`、`drafts` 字段直接丢弃。

### 「不再提示」反例：勾选残留 ≠ 记住的选择

勾选框绑定的是 `drafts[dialogId].dontAskAgain`，每次 `open` 都重置为 `false`，
关闭即删除；只有业务层在用户**带着勾选确认**时调用 `rememberPref('dontAskAgain', true)`
（写入 `prefs`）才算数。重建后 `shouldShowReminder(prefs) === false` 才抑制提醒；
而一次被取消的勾选在任何恢复路径上都不会复活成选中态。场景脚本专门回放了
「勾选后取消 → 保存 → 重建」（载荷中连 `dontAskAgain` 字符串都不存在）和
「勾选后确认记住 → 保存 → 重建」（偏好保留、提醒被抑制）两条对照路径。

与导航模块组合：

```js
import { createNavStack } from '../nav/src/nav.mjs';
const nav = createNavStack();
// 切后台时：
persistence.save(dialogs.state, { navSnapshot: nav.snapshot() });
// 重建时：
const { payload } = persistence.load();
nav.restore(payload.nav);          // 导航栈恢复
dialogs.restorePayload(payload);    // 只恢复 prefs，对话框不复活
```

## 3. 返回手势的两条路径

期望行为不变：**有对话框时第一次返回关框，第二次返回才退出页面**。关键是不能只依赖
「页面拦截返回事件」这一种投递方式。`src/back-router.mjs` 把两个系统边界入口
收敛到控制器的同一个幂等提交：

```
用户按返回
   ├─ 路径 A：事件传到页面 ──→ bus 'page-back' ──→ router.pageBack()
   │                                             └─ controller.handlePageBack()
   │                                                有顶框 → commitClose(top, back_page, dismiss)
   │                                                无框   → nav.back() / exitPage()
   └─ 路径 B：系统/弹层先消费返回、关掉对话框 ──→ bus 'system-dialog-dismiss'(id)
                                                 └─ router.systemDismissed(id)
                                                    └─ controller.notifySystemDismiss(id)
                                                       顶框匹配 → commitClose(id, system_back, dismiss)
                                                       已不在栈 → { action:'already_closed' }（幂等）
```

- `createPlatformBackBus({ mode, controller, defaultExit })` 是可测的平台模型：
  - `page-event`：返回始终投递页面（浏览器 `popstate`、多数 WebView）；
  - `system-dismiss`：有框时由系统通道处理（对应「某些系统返回事件在对话框弹出时
    不会传到页面」），无框时自动落到页面通道——所以第二次返回正常退出；
  - `default-exit`：不做对话框路由，直接走平台默认退出，用于复现旧 bug。
- 真实适配映射：Web 里打开对话框时 `history.pushState({ dialog: id })` 并监听
  `popstate` 走路径 A；原生容器里用 `OnBackPressedDispatcher` 注册回调或
  `Dialog.setOnCancelListener` 把系统关闭翻译成路径 B。**两个回调都要注册**，
  并都指向同一个 router。
- 竞争处理：路径 A 先关后，路径 B 的迟到回调看到空栈/未知 id，返回
  `already_closed`，不会二次 `commitClose`，因此不会发出第二条取消上报
  （场景断言 sender 调用数 = 1、reports 键数 = 1）。
- 旧实现对照测试：只挂页面拦截、总线处于 `system-dismiss` 模式时，系统通道无
  处理者 → `defaultExit` 被调用 1 次、页面退出，而 `ctrl.depth === 1`（框留在
  后台）——正是用户看到的现象；配合第 2 节的范围修复，即使随后状态恢复也不会弹回。

## 4. 模态与非模态

`chooseModality({ requiresDecision, destructive, blocking })` 给出选择规则：
需要明确决策、含破坏性/不可逆动作或承载取消/确认二选一的流程用**模态**
（阻断底层误操作，决策路径确定）；纯信息提示且不打断当前任务用**非模态**
（灵活但易误触）。模态「安全但可能困住用户」的前提由返回路径保证：
`handlePageBack`/`notifySystemDismiss` 永远先关闭栈顶对话框，任何模态都能被
返回键关掉，不存在只能点按钮的 trap。栈上的 `modal` 标记与 `controller.modal`
透传这一语义。

## 5. 原生对话框 vs 自绘遮罩：评分与选型

`src/choice.mjs` 对两条路线在两个维度上**各算一次分**（归一到 [0,1]，常量显式、
可被 bench 复核）：

| 路线 | 裸一致性成本（越低越好） | 定制自由度（越高越好） | 不做兜底时 |
| --- | --- | --- | --- |
| `native` 系统原生对话框 | 0.15（返回/焦点/重建由系统托管） | 0.25（样式受限） | 残余 0.15，达标 |
| `custom-overlay` 自绘遮罩 | 0.85（返回路由/焦点/恢复都要自己接） | 0.95（布局动效内容自由） | 残余 0.85，超预算 0.35 → 出局 |

选型规则 `chooseDialogStrategy`：

1. **安全闸**：应用兜底措施后的**残余一致性成本** `residual = max(0, 原始成本 − Σ措施减分)`
   必须 `<= budget (0.35)`，不达标路线直接出局——接不住返回/焦点/恢复就该用原生；
2. 达标路线按 `customizationFreedom` 降序，平手按残余成本升序。

本实现把自绘路线的五项兜底全部落地，减分合计 0.90：

| 兜底措施 | 减分 | 覆盖的风险 | 落地位置 |
| --- | --- | --- | --- |
| `local-first-close` | 0.18 | 异步关闭被网络阻塞 | `controller.commitClose` |
| `dual-back-paths` | 0.30 | 返回事件不到页面 / 系统先关框 | `back-router.mjs` |
| `restore-scope` | 0.22 | 重建复活 / 勾选残留 | `ui-state.mjs` + `persistence.mjs` |
| `focus-management` | 0.12 | 焦点跑出遮罩、Tab 失控、读屏焦点丢失 | `focus.mjs` |
| `deterministic-replay` | 0.08 | 时序不确定、两次状态不一致 | `ui-state.mjs` + `scenario.mjs` |

于是自绘残余成本 = `max(0, 0.85 − 0.90) = 0`，与原生同处安全区内，而自由度
0.95 ≫ 0.25 → **选定 `custom-overlay`（自绘遮罩）**。对照实验
`chooseDialogStrategy({ safeguardsFor: () => [] })` 下自绘残余 0.85 超预算，
规则改选 `native`——这正是「两种实现各算一次、按两项排序选一个」的确定性结果。

焦点模型 `createFocusManager` / `createDialogFocusScope` 是与 DOM 无关的纯语义：
打开时 `rememberExternal(触发元素)` 并把焦点移入首个可聚焦项，`Tab/Shift+Tab`
在框内循环（到边 wrap），关闭后 `restoreExternal()` 把焦点还给触发按钮；
真实适配层把选择器集合与 `element.focus()` 接到同一组调用即可。

## 6. 确定性重放

状态由纯 reducer 推导，事件日志即脚本：`store.log()` 拿到全部事件，
`replayEvents(events)` 从初始状态归约，结果与逐次 dispatch 深相等。
`scenario.mjs` 的主脚本（开框 → 勾选 → 弱网取消 → 上报在途 → 5000ms 后 ACK →
关闭后保存 → 销毁重建 → 第二框勾选并显式记住偏好 → 再重建）在两个独立世界
用相同的注入时钟与脚本化 sender 各跑一遍，断言：

- 两个控制器 `snapshot()` 深相等；
- 两份事件日志深相等；
- 用日志纯重放的状态与控制器快照深相等（`eventCount: 11`）。

reducer 不读时钟、不碰随机数；时间戳由注入的 `now` 带入事件，所以同串操作
重放任意次界面状态一致。

## 文件与验证

```
dialog/
  src/dialog.mjs        # 栈原语 createDialogStack/confirmResult + 100ms 阈值与耗时公式
  src/ui-state.mjs      # 纯 reducer、事件 store、重放、持久化白名单与清洗、提醒偏好语义
  src/persistence.mjs   # 可注入存储的持久化封装（默认内存存储）
  src/controller.mjs     # 本地优先关闭、异步上报/重试/发件箱/提示、双路径汇合、恢复
  src/back-router.mjs   # 双路径 router + 平台返回总线（page-event / system-dismiss / default-exit）
  src/focus.mjs         # 焦点陷阱与焦点归还纯模型
  src/choice.mjs        # 原生/自绘评分、安全闸选型、模态策略
  src/scenario.mjs      # 端到端脚本引擎：三个结论实测 + 15 项 conformance
  bench/run-dialog-bench.mjs  # CLI：运行场景并写 bench/dialog-results.json
  bench/dialog-results.json   # 最近一次运行的完整结果（数字随机器测量略有波动）
  test/dialog.test.mjs              # 原有栈/确认三态自检（保持不变）
  test/controller.test.mjs          # 本地优先关闭、失败提示/发件箱、预算、持久化、恢复
  test/back-router.test.mjs         # 两条路径、旧实现复现、竞争幂等、注销
  test/persistence.test.mjs         # 白名单、脏数据清洗、解析分类、偏好语义
  test/focus.test.mjs                # Tab 循环、焦点归还
  test/choice.test.mjs               # 评分/选型规则/模态策略
  test/replay.test.mjs               # reducer 与重放确定性
  test/bench-conformance.test.mjs    # 场景 15 项检查纳入 node --test
```

```bash
node --test dialog/test/          # 仅 dialog 自检（56 项）
node --test                       # 全仓库自检（333 项）
node dialog/bench/run-dialog-bench.mjs   # 重新生成 bench/dialog-results.json
```

设计取舍的一句话总结：**关闭路径只信本地状态；持久化只信显式事实；返回路径
两条都接、一个汇合点；自绘路线用一套兜底措施把一致性成本降到预算内，再凭
定制自由度胜出。**
