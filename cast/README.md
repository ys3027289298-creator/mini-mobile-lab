# cast

投屏：设备发现、画质自适应、断连重连，以及这次误投事故后的五处修改：**可信度分组、
接收方确认、配对落库、加密与六位数字、断开清屏**，外加发版后的灰度判据。

## 自检

```bash
node --test                         # 仓库全部模块
node --test cast/test/              # 仅本模块（90 项）
node cast/bench/cast-report.mjs     # 五个判断的可复现核算 + 末尾断言（退出码 0）
```

## 事故

内部评审会上投屏，画面投到了隔壁会议室的电视上，半份未公开财报被别的团队看到。
五个环节各有问题，按「设备发现 → 连接确认 → 会话维持 → 断开」的顺序修。

## 1. 设备发现：按当前账号是否连过分组

原来走局域网广播发现，把所有响应的设备平铺成一个列表。办公楼同网段几十台设备，
列表里全是陌生名字，用户随手点了第一个。

- **可信的唯一依据**：配对记录里的 `(accountId, deviceId)`。别的账号连过不算，
  信号强弱、名字像不像、厂商都不参与判断（`deviceTrust`）。
- **分组**：`rankDevices` 返回 `trusted`（最近连过的在前）和 `unknown` 两组，
  `unknown` 整组带 `needsConfirm: true`。没有可信设备时列表以陌生组开头，
  不会把陌生设备混进可信组。
- **第一个可点设备**：`firstSelectable` 有可信设备时一定是可信那台；
  没有则落在陌生组并带二次确认。「随手点第一个」不再等于误投。

`cast-report.mjs` 里 40 台设备、1 台连过：旧列表点第一个命中陌生的概率 97.5%，
新列表点第一个命中的是 `tv-401`（连过的那台）。

## 2. 连接确认：接收方弹窗优先，无弹窗靠类型标识

投屏建立后对方屏幕立刻显示内容，中间没有确认。现在：

- **接收方支持弹窗**（`supportsReceiverPrompt`）→ `confirmPlan` 返回 `receiver`，
  流程进 `confirming`，必须拿到电视端的 `receiverConfirm(true)` 才进握手。
- **不支持弹窗的老电视** → 退回发起端，判据是设备广播的**类型标识**
  （`CASTABLE_TYPES = tv / display / projector`），**不是名字或厂商**。
  类型缺失或不在可投屏类型里一律 `blocked`，安全默认。
- **已配对**的设备跳过确认（`confirmPlan(..., { paired: true })` → `none`）。

流程状态是显式枚举 `FLOW_STATES = idle / confirming / handshaking / connected`；
`displayActive` 只在 `connected` 为真，确认中、握手中的帧一律丢弃（`frame()` 返回
`shown: false`）。接收方拒绝 → 回 `idle`，不默认放行。

`finishHandshake` 还有一道加密门：`encrypted !== true` 且没有显式 `allowPlaintext`
时返回 `plaintext_link`，**明文链路一概不上屏**——加密没建立之前没有任何帧可以显示。

## 3. 配对落库：同一账号同一台设备直接连

`createPairingStore` 以 `(accountId, deviceId)` 为键 upsert，记录
`lastConnectedAt / sasVerified / sessionKey`。重复保存是覆盖不是追加，按账号隔离，
`forget` 可撤销。`persist` 是可选适配器，传 localdb 的表写入函数就能落到本地库。
配对只在**握手完成**时写入（`finishHandshake`），确认前不落库。

「跳过确认」只认**验证过的配对**（`sasVerified === true`）：库里有一条没验证过的
记录不够格，仍要接收方确认；再次握手也不会把已存的 `sasVerified` 抹掉。

## 4. 加密：配对时协商密钥，首次配对防中间人

- **协商**：`negotiateEncryption` 要求两端都支持加密才返回 `encrypted`；
  一端不支持默认**拒绝连接**，只有显式 `allowPlaintext` 才降级为明文——不静默降级，
  因为明文投屏 = 同网段可抓画面。
- **链路门**：`linkAllowsFrame` 要求 `encrypted === true` 且 `keyId` 存在，
  否则任何帧都不许上屏。密钥标识由 `createSessionKey` 生成，不含密钥材料。
- **防中间人**：首次配对两端显示同一串数字（`computeSas`），由两端公钥与设备标识
  派生出 6 位十进制。任何一方换了公钥（中间人介入），数字就不同，
  用户一眼看出不一致即可中止。
- **长度由碰撞概率定出**：`SAS_DIGITS = 6`，取值空间 `10^6`，
  单次误撞 `1e-6`（纯明文猜测）；此外攻击者还得让用户看不出数字变化。
  `SAS_MATCH_PROBABILITY` 直接从位数导出，改位数概率跟着变。
- **只给一次机会**：`createSasPairing` 超时作废（默认 60s），
  已结束的会话不能再来一次；`verifySas` 在两端不一致时**即使用户点了确认也不通过**。

## 5. 断开：主动清屏，不留最后一帧

用户走出会议室后连接自动断开，原来画面定格在最后一帧——那一帧可能正停在敏感内容上。
`disconnect()` 在同一个同步动作里清 `lastFrame` 并返回 `clearScreen: true` /
`retainedFrame: null`；断开后 `frame()` 一律 `shown: false`。每次断开记一次 `clears`。

## 6. 灰度：盯误投率，超线回滚

`canaryGate` 用单侧 95% 置信上界判断，不拿小样本下结论：

| 样本 | 误投 | 点估计 | 上界 | 动作 |
| --- | --- | --- | --- | --- |
| 20 | 0 | 0% | 0% | hold（还差 180 场） |
| 200 | 1 | 0.50% | 1.48% | **rollback**（超 0.5% 阈值） |
| 500 | 0 | 0% | 0.38% | continue |
| 5000 | 2 | 0.04% | 0.07% | continue |

默认 `DEFAULT_CANARY = { maxMisCastRate: 0.005, minCasts: 200, z: 1.96 }`。
200 场里出现 1 次误投，上界约 1.5%——内部评审要求「误投不能再发生」，所以回滚。

## 取舍：限制越严越安全，但步骤越多

`rankPolicies` 固定按**误投率优先、步骤其次**排序。本报告里的四个候选：

| 排名 | 做法 | 误投率 | 步骤 |
| --- | --- | --- | ---: |
| 1 | 可信分组 + 接收方确认 | 0% | 2 |
| 2 | 再加断开清屏 | 0% | 3 |
| 3 | 只做可信分组 | 2% | 1 |
| 4 | 原平铺列表 | 97.5% | 0 |

清屏不增加用户步骤（它是断开时的自动动作），所以第 2 名只是排序里的并列项；
真正被选中的是「可信分组 + 接收方确认」——零误投里步骤最少的。
