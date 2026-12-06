# onboard

新手引导模块。覆盖版本化显示判断、首次安装与版本升级分流、跳过/完成分离、
迁移完整性度量、账号状态合并、权限感知跳步，以及可重放的确定性判断。

跑自检：

```bash
node --test onboard/test/onboard.test.mjs onboard/test/onboard-policy.test.mjs
# 或仓库根目录全量：
npm test
```

## 显示判断

判断不再依赖「本地有没有完成标记」。标记是新版本才引入的，老用户本地没有，
按有无标记会把老用户误判成新用户、误发基础引导。现在的规则：

1. 完成标记里存完成时的版本 `completedVersion`。只有 `completedVersion < currentVersion`
   才进入「要不要显示、显示哪一份」的判定；版本不低于当前直接不显示。
2. 没有标记时（含老用户标记缺失），用安装时间与当前版本发布时间分类：
   - `installedAt < releaseAt(currentVersion)`：发布前安装的老用户，属于**版本升级**，
     内容取 `whatsnew`（只讲新增功能，`WHATS_NEW_STEPS`）。
   - `installedAt >= releaseAt`：发布后首次安装，属于**首次安装**，
     内容取 `basic`（基础功能，`BASIC_GUIDE_STEPS`）。
   - 时间缺失时按新用户兜底给基础引导。
3. 同一版本内：完成（`completedVersion >= currentVersion`）不显示；
   跳过（`skippedVersion == currentVersion`）本次启动不自动显示，
   但设置里调用 `reopen()` / `decideGuide(record, { auto: false })` 可以重新进入；
   跳过标记属于旧版本时，新版本仍会发新增引导。
4. 中途退出保留 `lastIndex`，下次 `reason: 'resume'` 从原位置继续，内容沿用记录里的
   `guideKind`。

核心入口：`decideGuide(record, ctx)`（返回 `show / reason / variant / steps / ...`），
`shouldShow(record, options)` 保留旧签名与旧默认规则；旧形态调用
（只有 `completedVersion`、不带安装上下文）行为与原实现一致，
带入 `installedAt/releaseAt` 或独立跳过标记后自动走新策略。

`reason` 取值：`first_time`、`fresh_install`、`legacy_missing_marker`、
`version_upgrade`、`completed`、`skipped`、`resume`、`manual_reopen`、
`same_major`（旧 `majorOnly` 门控）、`invalid_version`。

## 跳过与完成

- `markCompleted(record, version, { now })`：只有走完全部步骤才调用，
  写 `completedVersion/completedAt`，清活动位置。完成才算完成。
- `markSkipped(record, version, { now, index })`：中途跳过单独写
  `skippedVersion/skippedAt/skipCount`，绝不写 `completedVersion`；已有完成标记保留。
- 底层 `step(steps, index, action)` 的 `skip` 仍是步骤机动作文义
  （返回 `{ done: true, skipped: true }`）；「跳过算不算完成」由记录层区分。
- `createOnboard()` 控制器把会话串起来：`launch(ctx)` 启动、`next()/back()/skip()/complete()`
  推进、`reopen()` 从设置重入，可选注入 `storage`（`{ load, save }`）与
  `account`（`{ load, save }`）适配器、`now` 时钟和 `requestPermission` 申请钩子。

## 迁移完整性度量

标记缺失比例按题目公式：

```
标记缺失比例 = 标记缺失数 / 总用户数
```

对应 `missingMarkerRate(users)`（别名 `misjudgedRate`）与 `auditMigration(users)`，
阈值常量 `MIGRATION_MISSING_RATE_LIMIT = 0.001`（千分之一）。
`auditMigration` 返回 `{ total, missing, marked, rate, threshold, clean, overLimit }`；
`rate > 0.001` 即迁移没做干净（恰好等于阈值算干净）。

`migrateLegacyUsers(users, { currentVersion, releaseAt })` 做迁移补标记：
只给「当前版本发布之前安装」且缺标记的老用户补一条带旧版本
（`lastVersion/previousVersion/appVersion`，缺省 `0.0.0`）的完成标记，
使版本比较仍落在升级分支、只发新增引导；发布后安装且无标记的真新用户保持缺失，
不伪造完成记录。迁移后审计比例应降到千分之一以内。

## 多端同步

- 同步时机由登录状态决定：`syncOnboard({ local, account, loggedIn })`。
  未登录返回 `mode: 'local'`，记录只存本地；登录后把本地记录与账号记录合并。
- 合并规则是「取更靠后的状态」，具体为状态秩
  `none(0) < in_progress(1) < skipped(2) < completed(3)`，即**已完成优先**；
  同秩再比最近事件时间（`completedAt/skippedAt/updatedAt`）。
  版本号取更高、时间取更晚、位置与计数取最大，字段做并集。
  见 `mergeRecords(local, remote)`（别名 `mergeOnboardingState`）。
- 端到端语义：手机上完成并登录后，账号记录为 completed；平板登录合并到 completed，
  `decideGuide` 不再显示，一次完成各端生效。控制器 `login(accountRecord?)` 完成
  本地与账号的合并与回写。

## 引导与权限

步骤用 `requires`（或 `permission`/`permissions`，字符串或数组）声明依赖权限。
`permissionStatusOf(permState, perm)` 兼容 `{ perm: 'granted'|'denied'|'blocked'|'unknown' }`
对象、`Map`、`Set`、布尔值，以及 `permission` 模块 `createPermission()` 实例
（带 `status(p)`）。`planGuideSteps(steps, permState)` 给每一步标出：

- `show`：无依赖或权限已授予；
- `request_permission`：依赖状态未知，到达时可发起申请；
- `skip_permission`：依赖被拒绝或永久拒绝，自动跳过该步。

`nextAccessibleIndex(steps, index, permState)` 找下一个可展示步骤；
控制器 `next()` 会自动跨过所有 `skip_permission` 步骤，遇到申请钩子时先申请、
按结果重新规划——拒绝后后续依赖步骤全部跳过，引导不会卡在失效步骤上。
旧的 `permPolicy(asked, denied)` 保留（被拒过不再弹、问过不再问）。

## 确定性

所有判断函数都是纯函数：时钟只由参数注入（标记写入的 `now` 可传固定值），
判断内部不读当前时间、不做随机。同一份记录重放两次，返回对象逐字段相等
（`onboard-policy.test.mjs` 中有重放断言与 JSON 往返断言）。
反例是「每次启动都显示引导」：版本/标记/安装时间任一稳定输入都给出稳定结论，
老用户不会被反复打扰。

## 方案对照

- 本实现（版本号标记 + 安装时间分流 + 独立跳过态 + 账号合并 + 权限感知步骤）：
  老用户只看新增、新用户看基础；跳过可重入；多端一次完成；权限拒绝不卡死。
  代价是记录状态较多（完成/跳过/进行中 + 版本与时间戳），用单一记录结构和纯函数
  状态机控制复杂度，重放确定。
- 分版本引导：为每个版本维护一份引导配置并按版本差触发。能精确讲每个版本的新增，
  但配置与状态数量随版本增长，同版本内的跳过/完成/同步仍需要本模块的状态语义，
  否则会退化成每次版本变化都弹。
- 只在新用户首次打开时引导：实现最简单，天然不会打扰老用户；但升级用户的新功能
  没有触达通道，无法满足「版本升级只讲新增的」这一要求，也没有多端完成语义。
