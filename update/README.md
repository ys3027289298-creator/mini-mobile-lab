# update

`node --test` 跑自检（全仓 `node --test`；本模块 78 个用例）。

原有能力保持不变：`compareVersion` 版本比较、`policy` 强制/可选更新策略、
`inRollout` 设备稳定灰度、`verifyPackage` 包大小与摘要校验。

## 事故复盘后的更新机制

新版本全量发布后打不开，紧急回滚只能把服务端版本标记改回去；**已经安装并激活的
用户无法远程降级**，只能等下一个修复版本。所以机制设计围绕「限制首批影响面」
和「在生效前留撤回窗口」两件事展开。

### 1. 分批比例由可接受的影响面定出

首批比例写成式子：**首批比例 = 可容忍的故障用户数 ÷ 日活**（`firstBatchRatio`），
不写死常量。例如 DAU 1,000,000、可容忍 1,000 个故障用户 → 首批 0.1%。

`createRollout` 以公式结果为首档，之后按 `5% → 10% → 25% → 50% → 100%`
逐档 `advance` 放量，支持 `pause`（停在当前比例）/`resume`/`abort`（撤回，
对应服务端标记改回，之后 `offers` 全 false）。

分桶用 FNV-1a 对「版本盐 + 用户 id」取模（`stableBucket`、`inRatio`、
`inVersionRollout`）：同一用户同一版本重放结果不变，不同版本重新洗牌。
**按用户随机分桶，不按设备型号**——按型号分桶时被选中的型号整型号全量进入首批，
某型号出问题影响面反而集中。`selectModelBatch` 是被否决的对照方案，
测试里构造了「稀有型号整型号 1000/1000 受影响、随机桶只命中约 10%」的反例。

### 2. 下载与安装是两个阶段：下载完不立刻装，等下次冷启动

`createStagedUpdate` 状态机：

```
idle → downloading → staged（包校验通过并暂存，不弹安装）
staged     -- 冷启动 + 服务端标记有效 --> installed（执行安装，进程仍跑旧版）
installed  -- 下一次冷启动 --> active（新版本生效）
staged     -- 标记撤回/改指旧版本 --> revoked（丢弃暂存包，永不安装）
staged/installed -- 到期且标记有效 --> active（强制重启生效）
```

- `completeDownload` 先过 `verifyPackage`，通过后只进入 `staged`，
  返回 `promptInstall: false`——下载完不再立刻提示安装。
- 冷启动 `onColdStart(marker)` 先核对服务端标记：`markerAllowsPackage`
  要求标记 `released`、未撤回、版本与暂存包完全一致。
- 撤回动作就是 `rollbackMarker(marker, { to: '1.9.0' })`：标记改回旧版本并置
  `withdrawn`；已经下载的包在冷启动核对时被判 `discard_staged`，
  `installPromptDecision` 对撤回态返回 `prompt: false`，不再提示安装。
- 已 `active` 的版本 `revoke` 被拒（`reason: 'active'`）——这是「已更新用户回不去」
  的边界，只能靠修复版本 + `policy` 的强制更新推下去。

### 3. 强制生效期限按问题紧急程度定

用户可能一直不重启，新版本永远不生效，因此设强制期限（`activationDeadline`）：

- **安全类：当天**——截止到设备本地日历日 `23:59:59.999`（不解释成滚动 24 小时）；
- **功能类：一周**——就绪时间 + `FEATURE_GRACE_MS = 7 天`。

到期后 `due` 为真，`forceActivate` 返回 `{ forced: true, restart: true }`
强制重启生效；强制前会再核对一次最新标记，若已撤回则撤回优先、转 `revoked`。

### 4. 接口版本兼容：两个方向都要处理，至少兼容一个版本

当前接口 `CURRENT_API_VERSION = 2`，保留 `LEGACY_API_COMPAT_VERSIONS = 1`
个旧版本，`supportedApiVersions(2)` 为 `[1, 2]`：

- **服务端先更新、用户还没更**（旧客户端 v1 → 新服务端 v2）：
  `apiCompatibility` 判为 `legacy_client_on_new_server`，v1 请求走兼容层；
  差距超过一个窗口判 `client_too_old` 并给 `force_update`。
- **用户先更新、服务端还没准备好**（新客户端 v3 → 旧服务端 v2）：
  协商到 `negotiated: 2` 并标记 `downgradeClient`；`downcastRequest` 按
  `API_FIELD_SINCE` 剥除旧服务端不认识的新字段（如 v3 的 `deferredInstall`）。
  `handleApiRequest` 是统一入口，返回协商版本与可处理的请求体。

### 5. 两种发布渠道对照，按发布时延与权限成本排序

`RELEASE_CHANNELS` 给出两项成本：

| 渠道 | 发布时延 | 权限成本 | 特点 |
| --- | --- | --- | --- |
| `app-store` 应用商店 | 高（约 24h，审核+上架） | 低（安装由商店接管，无需安装权限） | 用户信任高；受审核节奏约束 |
| `in-app` 应用内自更新 | 低（约 0.5h，CDN+标记分钟级） | 高（`REQUEST_INSTALL_PACKAGES`、未知来源授权、ROM 适配；iOS 只能跳商店） | 快，且分批/延迟安装/标记撤回都依赖它 |

`chooseReleaseChannel` 加权打分（成本越低越好，平分按名字字典序）：
默认权重 `{ latency: 0.6, permission: 0.4 }` 体现紧急止血时时延优先，选 `in-app`；
等权 0.5/0.5 时两者总分平局，字典序选 `app-store`；只看权限选商店、只看时延选自更新。
实际体系是双轨：紧急修复与灰度撤回走应用内通道，常规版本走商店背书。

## 三个结论与两成误差

| 三个数 | 结论 | 代码落点 |
| --- | --- | --- |
| 分批比例 | `可容忍故障用户数 / 日活`（公式，示例画像下 0.1%） | `firstBatchRatio` |
| 强制生效期限 | 安全 1 天（当天末）／功能 7 天 | `FEATURE_DEADLINE_DAYS=7`、`SECURITY_DEADLINE_DAYS=1`、`activationDeadline` |
| 接口兼容版本数 | 1 个旧版本（当前 v2，兼容 v1） | `LEGACY_API_COMPAT_VERSIONS=1`、`apiCompatibility` |

`withinTolerance(actual, expected, 0.2)` 把「误差不超过两成」做成可执行判定；
测试用大样本命中率、期限常量、兼容版本数分别校验。

## 确定性重放

全部计算是纯函数，状态机的时钟与标记都由参数/事件注入，不使用 `Math.random`
或隐式 `Date.now`：

- `replayBatch(users, config)` 对同一批用户评估两次更新状态，`identical` 为真、
  两次结果 `deepEqual`；
- `reduceUpdateLifecycle(events)` 重放整条 `download → cold_start → revoke/force`
  事件序列，两次得到完全相同的终态与每步输出。
