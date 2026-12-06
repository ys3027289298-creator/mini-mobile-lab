# audio

音频焦点与中断策略的纯逻辑模块（Node.js ESM，无第三方依赖）。
自检：`node --test audio/test/`（或根目录 `node --test` 跑全部模块）。
确定性重放演示：`node audio/bench/replay-focus.mjs`（退出码 0 表示两次重放轨迹一致，并写出 `audio/bench/focus-replay-results.json`）。

## 解决的反馈

> 听歌的时候导航一说话，音乐就停了。期望行为是把音乐音量压低（duck），导航说完后恢复。

这条反馈牵出五件事，本模块全部落成可测的逻辑：

1. **焦点申请方式**：导航短提示原来申请的是「独占」（`gain` / `AUDIOFOCUS_GAIN`），独占会让持有焦点的音乐完全停止。导航提示应申请「短暂独占 + 允许压低」（`transient` / `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`），音乐只压低、不停止。
2. **释放时机**：提示播完后必须**显式释放焦点**，否则压低状态一直挂着，音乐不会恢复。释放点是「提示音播放完毕」，不是「开始播放」——太早释放音乐立刻弹回，太晚释放音乐一直被压着。
3. **完成事件来源**：播放器有播完回调（`onEnded` / `onComplete` / `addEventListener('ended')` / `on('ended')` / `onended`）就用回调，在播完瞬间释放；没有回调时按「预估时长 + 调度余量」计时兜底。余量取系统调度延迟对应的安全量，**超过 200ms 的偏差用户就能听出来**，所以默认余量为 `RELEASE_MARGIN_MS = 200`。剩余占用写成公式：

   ```text
   剩余占用(ms) = 提示时长 durationMs + 余量 marginMs - 已播放进度 playedMs
   ```

   对应 `remainingHoldMs({ durationMs, marginMs, playedMs })`。提示开始时 `playedMs = 0`，计时总长就是 `durationMs + marginMs`；进度更新后用同一公式重算释放点。
4. **来电（系统级中断）**：来电时不能只压低，要**暂停**音乐，并把播放位置保存在**应用内**（系统中断回调不带位置）；来电结束后从保存的位置继续，而不是从头播放。
5. **蓝牙设备拔出 / 路由切换**：设备拔出后系统把音频切回扬声器。按「被拔出的设备是否私密」决定处置：耳机/耳麦/耳塞（私密）拔出 → 暂停，避免突然外放；蓝牙音箱/车载/扬声器（共享）断开 → 可以继续。

另外要求：**同一串焦点申请重放两次，压低与恢复的轨迹必须完全一致**。管理器所有时间来自注入的 `now`，不碰墙钟、不用随机数；`audio/bench/replay-focus.mjs` 与 `audio/test/replay.test.mjs` 锁定这一点。

## 焦点类型与对方反应

| 常量 | 对应 Android | 申请方场景 | 持有音乐的反应 |
| --- | --- | --- | --- |
| `FOCUS_KIND.GAIN` (`'gain'`) | `AUDIOFOCUS_GAIN` | 音乐本身、长音频 | `stop`：完全停止 |
| `FOCUS_KIND.TRANSIENT` (`'transient'`) | `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` | **导航短提示** | `duck`：压低音量，释放后恢复 |
| `FOCUS_KIND.TRANSIENT_EXCLUSIVE` | `AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE` | 录音等需要别人暂停的短场景 | `stop`：暂停 |
| `FOCUS_KIND.MIX` (`'mix'`) | 不申请焦点 | 直接混音 | `mix`：同时播放，提示可能被盖住 |

`incumbentReaction(kind)` 给出映射。模块底部的 `requestFocus(current, want, { mixable })` 是焦点判定原语（保持原有契约）：`requestFocus('music', 'transient')` 返回 `{ granted: true, duck: 'music' }`。

## 推荐用法

### 导航提示：压低 → 播完 → 释放恢复

```js
import { createAudioFocusManager, remainingHoldMs } from './audio/src/audio.mjs';

// 生产环境不传 now，使用墙钟；测试/重放注入虚拟时钟。
const focus = createAudioFocusManager({ duckLevel: 0.2 });

focus.musicStart({ positionMs: currentPosition }); // 音乐开始，持有长焦点

// 播放器带播完回调：把播放器传进来，管理器自动在播完时释放焦点。
const player = new TtsPlayer(/* ... */);
focus.playNavPrompt({ id: 'turn-120m', durationMs: 1800, player });
// 期间 focus.state.music.ducked === true，宿主把音乐音量乘上 duckLevel。
// player 触发 ended 回调 -> 自动 completePrompt -> 释放焦点 -> 音乐恢复原音量。

// 播放器没有回调：给预估时长，管理器算出 releaseAt = now + duration + 200。
const r = focus.playNavPrompt({ id: 'turn-500m', durationMs: 1200 });
console.log(r.completion); // 'timer'
console.log(r.releaseAt);  // 释放时刻（ms，按注入时钟）
// 宿主可用真实定时器在 r.releaseAt（相对 now 的 remainingMs）后调用
// focus.completePrompt(id)；测试/虚拟时钟里推进时间后调用 focus.tick()。
```

要点：

- `playNavPrompt`（别名 `playPrompt`）固定申请 `transient`，内部调用 `requestFocus(incumbent, 'transient')` 得到 `duck: 'music'`，先发 `focus-request` 再发 `duck` 事件。
- 完成路径汇合到幂等的 `completePrompt(id)`：回调、手动句柄 `session.end()`、`tick()` 计时都可能触发，重复到达不会重复恢复（`unduck` 事件只发一次）。
- `tick()` 只处理计时型提示的到期释放；在 `releaseAt` 之前调用不会恢复音乐。
- `reportPromptProgress(playedMs)` 在无回调时按公式重算释放点。
- 管理器维护 `events`（纯数据轨迹的浅拷贝），每条事件含 `seq` 与 `t`，可直接用于日志、录屏核对与重放比对；也可通过 `onEvent` 订阅。

### 来电：暂停 + 记住位置 + 挂断续播

```js
focus.reportPosition(player.getPositionMs());   // 宿主持续同步进度
focus.callIncoming();                            // 或 callIncoming({ positionMs })
// -> { action: 'pause', resume: true, savedPositionMs: 12000 }
//    音乐暂停，位置 12000 保存在管理器（应用）里；若导航提示正在播会先释放它。

// 系统来电结束回调（不带位置）：
focus.callEnded();
// -> { action: 'play', position: 12000, positionMs: 12000 }
//    宿主把音乐播放器 seek 到 12000ms 再播放，而不是从头开始。
```

纯函数 `onInterrupt('pause')` / `resume({ wasPlaying, position })` 仍是更底层的判定，管理器的来电流程与它们的约定一致；本来没在播放时 `callEnded()` 返回 `{ action: 'none', reason: 'was_not_playing' }`，不会凭空起播。

### 蓝牙设备拔出

```js
decideRouteLoss('bluetooth_headset'); // { action: 'pause',  private: true,  kind: 'bluetooth_headset' }
decideRouteLoss('蓝牙耳机');           // 中文别名同样识别
decideRouteLoss('bluetooth_speaker');// { action: 'continue', private: false, kind: 'bluetooth_speaker' }

focus.deviceDisconnected('wired_headphone'); // 暂停并记录位置，之后 focus.resumeAfterRoute() 回到原位置
focus.deviceDisconnected('bluetooth_speaker'); // 音乐继续
```

`classifyDevice(device)` 接受类型字符串（含中英文别名）或 `{ kind, private }` 对象；显式 `private` 标志优先级最高。私密设备集合：有线耳机/耳塞、蓝牙耳机/耳麦/真无线耳塞；共享集合：蓝牙音箱、扬声器、免提、车载音频。

### 三种做法对照

`compareFocusStrategies(prompts)` 用同一串提示跑三种策略并统计结果：

```js
const r = compareFocusStrategies(['nav-1', 'nav-2', 'nav-3']);
r.exclusive.stops;          // 3：每条独占提示都让音乐完全停止（反馈中的反例）
r.exclusive.musicStoppedRepeatedly; // true
r.transientDuck.ducks;     // 3
r.transientDuck.recovered; // 3：每次播完释放后都恢复
r.mix.rounds;              // 全部 musicAfterRequest='playing'，maskingRisk=true
```

取舍：焦点管理（本方案）需要协调焦点状态与释放时机、要处理来电/拔设备等状态，但体验好、提示清晰；直接混音最自由、没有冲突，但音乐音量大时导航可能听不清；全部用独占则音乐会随每条提示反复停止。

## 文件结构

- `src/audio.mjs`：原有四个纯函数（`requestFocus` / `resume` / `onInterrupt` / `effective`）+ 焦点常量与映射、计时公式、设备隐私策略、策略对照、`createAudioFocusManager` 状态机。
- `test/audio.test.mjs`：原有自检（12 条）。
- `test/focus.test.mjs`：新行为的完整单测（公式、设备判定、管理器压低/恢复/回调/计时/来电/拔设备/监听）。
- `test/replay.test.mjs`：固定脚本两次重放轨迹一致的验收测试。
- `bench/replay-focus.mjs`：确定性场景脚本、`runCanonicalReplay` / `replayTwice` / `CANONICAL_SCRIPT` / `EXPECTED`，直接运行输出时间线并写 `bench/focus-replay-results.json`。
- `bench/focus-replay-results.json`：最近一次 bench 运行的结果快照（`replayConsistent: true`）。

## 运行

```bash
node --test audio/test/          # 只跑 audio 模块
node --test                      # 仓库全部模块自检
node audio/bench/replay-focus.mjs # 重放演示 + 写结果 JSON
```
