---
id: PKG-ADAPTER-QQ-OFFICIAL
title: "@roost/adapter-qq-official 官方 QQ 机器人适配器"
lang: zh-CN
type: readme
status: active
updated: 2027-01-01
tags: [adapter, qq-official]
summary: 基于 adapter@1 契约接入 QQ 官方机器人，首期支持私聊与群 @ 文本消息收发与 Markdown 内联表情出站。
related: [PKG-ADAPTER-QQ-OFFICIAL-EN, ADR-0002]
---

# @roost/adapter-qq-official

## 用途

`adapter-qq-official` 是 Roost 的平台适配器模块（`kind: adapter`），通过 `adapter@1` 契约接入 QQ 官方机器人（QQ 开放平台）。适配器负责获取 access token、维护 WebSocket 网关连接、将入站事件归一为统一 `Message` 模型，并把出站 `Message` 转换为 QQ 官方消息体。

## 配置字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `appId` | `string` | 是 | QQ 开放平台机器人 AppID |
| `clientSecret` | `string` | 是 | QQ 开放平台机器人 AppSecret，不得写入日志或报告 |
| `intents` | `number` | 否 | 网关订阅的 intents 位掩码，默认 `1 << 25`（群与私聊事件） |
| `wsUrl` | `string` | 否 | 直接指定网关地址；必须为 `wss://`，缺省时调用 `GET /gateway` 获取 |
| `apiBase` | `string` | 否 | OpenAPI 基础地址，默认 `https://api.sgroup.qq.com` |
| `tokenEndpoint` | `string` | 否 | access token 接口地址，默认 `https://bots.qq.com/app/getAppAccessToken` |
| `heartbeatTimeoutMs` | `number` | 否 | 网关心跳 ACK 超时（毫秒），默认 `45000`；超时后关闭旧连接并按退避重连 |
| `faceImages` | `"auto" \| "off"` | 否 | 表情出站模式：`auto`（默认，单条 Markdown `msg_type=2` 内联直链小图）或 `off`（显式关闭表情出站，剥离全部标记为纯文本，除 QQ API 外不发任何请求）；对应 `ROOST_QQ_FACE_IMAGES` |
| `faceImageSize` | `number` | 否 | 内联表情图边长（整数 8–32，默认 20；非法值连接前 fail-closed 拒绝）；对应 `ROOST_QQ_FACE_IMAGE_SIZE` |
| `attachments` | `{ mode?: "auto" \| "off"; hostAllowlist?: string[] }` | 否 | 附件入站（044）：`mode` 默认 `auto`（解析并允许安全下载入站附件），`off` 显式关闭（忽略全部附件字段，仅保留文本占位，不发任何下载请求）；`hostAllowlist` 为附件下载域白名单（合并默认 `multimedia.nt.qq.com.cn`），仅接受 `https` 且无 userinfo/端口的 URL |

`fetchImpl`、`socketFactory`、`now`（时间源，默认 `Date.now`）与 `host` 为测试/嵌入注入点，生产环境无需设置。043 起不再存在 `mediaFs`/`faceImageService`/`uploader`/`faceImageDir`/`dataDir` 注入点（本地表情素材链路已整体移除）。

## 建议环境变量

后续 CLI 读取以下环境变量并注入模块配置：

- `ROOST_QQ_APP_ID` — 对应 `appId`
- `ROOST_QQ_CLIENT_SECRET` — 对应 `clientSecret`

## 事件与能力

- 支持入站事件：`GROUP_AT_MESSAGE_CREATE`（群 @）与 `C2C_MESSAGE_CREATE`（私聊），归一后经 `message.received` 交给内核；其余事件忽略。
- 入站 `content` 在适配器边界解析 `<faceType=...>` 表情标记为结构化 face 段（含 `faceType`/`faceId?`/`ext?` 原始字段与 `@roost/qq-face` 归一化的 `kind`/`name?`/`display`），文本按原顺序保留为 `text` 段；纯文本消息结果与既有 `[{type:"text", text}]` 一致。
- 出站：按 `channel.type` 调用群消息或私聊消息接口，`reply` 段映射为 `msg_id`；群消息携带 `msg_id` 时同时带 `msg_seq`。纯文本回复为单条 `msg_type:0`；含系统表情的回复为**单条** `msg_type:2` Markdown 消息（`markdown.content`，外层 `content` 不传），表情由代码内联为 `![规范名 #Npx #Npx](QFace 直链)`，无论多少表情只占 1 次被动回复并递增一次 `msg_seq`。
- 能力声明服务 `adapter.qq-official.capabilities@1`：`markdown: true`、`buttons: false`、`recall: false`、`edit: false`、`mediaUpload: false`、`maxTextLen: 2000`、`rateLimit: 5`。
- 服务名：`adapter.qq-official@1`（机器人实例）、`adapter.qq-official.capabilities@1`（能力声明）。

## 群聊被动回复

QQ 官方群聊中，携带入站 `msg_id` 的消息属于被动回复，无需开启「机器人主动在群聊内发言」开关。适配器在每个连接闭包内按 `(群, 入站 msg_id)` 管理状态（私聊不记录），群消息出站按以下规则补齐：

- 入站 `msg_id` 去重：重复投递的同一 `msg_id` 不会重置计数或时间窗口；新的不同 `msg_id` 建立独立状态并成为该群最新自动回复目标。去重集合与状态表均有界清理。
- 被动回复窗口为入站后 5 分钟（300000 ms，按消息接收时间，含边界），每条入站消息最多 5 次被动回复；**自动回复与显式 `reply` 共享同一额度与窗口**（对齐官方发送接口的 5 条/5 分钟限制），窗口过期或额度耗尽后发送不再带 `msg_id`/`msg_seq`（降级为不带被动标识的主动群消息）。
- 发送前**同步原子预占**名额：同一 tick 并发发送最多 5 个获得被动回复资格，超出者按既有语义降级为不带 `msg_id` 的主动消息；发送失败归还名额（不消耗额度），发送成功才提交计数。
- `msg_seq` 从 1 开始按 `(群, msg_id)` 每次发送尝试递增，失败尝试也递增；`QQMessagePayload`/`QQOutboundPayload` 与 `openapi.ts` 透传该字段。
- 显式 `reply` 段指定的 `msg_id` 优先，但与自动回复一样消耗共享额度并受同一窗口约束；显式目标未被跟踪、窗口过期或额度耗尽时**安全失败**：该次发送不带 `msg_id`/`msg_seq`（降级为主动消息并记录日志），从不静默重建状态或重置 `msg_seq`。缓存淘汰时烧录序号水位，重新录入的 `msg_id` 恢复水位并在窗口可疑期内不恢复额度，`msg_id+msg_seq` 不会重复。
- 私聊行为不变（不补 `msg_id`/`msg_seq`）；适配器 `close()` 清理跟踪器状态。跟踪器公开方法 `recordInbound({ groupId, msgId })`、`reserveAutoReply({ groupId })`、`reserveExplicitReply({ groupId, msgId })`（返回 `undefined` 表示无法被动回复）、`availableReplies({ groupId, msgId })`、`clear()` 均使用结构化对象参数。

## 表情语义（R-004）

- 入站解析：`<faceType=1,faceId="187",ext="...">` 先做结构化解析（支持单/双引号、引号内逗号与转义引号、任意属性顺序），再经 `@roost/qq-face` 归一化：`faceType=1`（系统小黄脸）以 base64 `ext` 中的官方名称为权威，缺失时按协议 `faceId` 查表，仍未知时安全占位 `【表情】`；`faceType=4/6`（表情包/超级表情）仅从 `ext` 取名（`[表情包: 名称]`/`[表情包]`），**绝不查小黄脸表**；未知/畸形 `faceType` 归一为 `kind:"unknown"`（`[表情]`）。未闭合或畸形标记（缺少 `>`、属性无 `=`、引号未闭合、标签内出现 `<` 等）原样保留为文本，不崩溃、不丢字；`ext` 非法/超长/含控制字符或尖括号时拒绝取名且不回显原始串。
- 模型可见语法：系统表情为 `【表情: 名称】`（全/半角冒号与空白容忍），表情包为 `[表情包: 名称]`/`[表情包]`（仅上下文，不可发送）。不再产生旧 `[face:<type>]` 占位；历史文本中的 `[face:N]` 在出站时清除。
- 出站表情（Markdown 内联直链，不再发 `0x14`，不再富媒体拆条）：`【表情: 名称】`（含别名、全/半角冒号与空白）由 `@roost/qq-face` 的 `planFaceOutbound` 规划为有序文本/表情片段；未知名称、表情包标记、半截标记、裸 `【表情】`、遗留 `[face:N]` 与原始 `<faceType=...>` 一律清洗/丢弃，绝不输出字面标记或 `0x14` 控制字符。含表情的回复由代码渲染为**单条** `msg_type:2` Markdown 消息：文本段 markdown 全角转义（`［］（）＜＞`，模型文本无法形成图片/链接/HTML 语法或伪造尺寸/URL），表情段内联 `![规范名 #Npx #Npx](https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png)`（默认 20px，`faceImageSize`/`ROOST_QQ_FACE_IMAGE_SIZE` 8–32 可调）。URL 仅由固定可信域名 + 校验后的数字 `faceId` 拼接；**运行时不下载、不缓存、不读写任何本地表情图片**，不调用 `/files`，图片由 QQ 平台自行转存渲染（qq.com 后台消息 URL 配置白名单无需适配）。
- 无自动降级：Markdown 发送失败按正常发送失败处理（错误可读、脱敏、预留槽位释放、原样抛出），**不**自动重试为富媒体、**不**剥离文本重发、**不**静默成功；`ROOST_QQ_FACE_IMAGES=off` 为用户显式关闭（剥离全部表情标记为纯文本 `msg_type:0`，除 QQ API 外不发任何请求），不是降级。
- 配额：含表情的回复占且仅占 1 次被动回复（单次 `msg_id`/`msg_seq`），自动与显式共享额度；额度耗尽转不带 `msg_id` 的主动发送属配额语义；清洗后内容为空的消息在发送层拒绝发送（与 agent-command 交付空文本语义对齐）。
- Markdown / 不支持控制字符的通道：`markdownSafe: true`（或 codec 声明 `markdownSafe`）时**只剥离**全部表情标记，不发图片、不产生控制字符。
- 截断与空内容：`maxTextLen` 截断不切开代理对、不残留控制字符；清洗后 `content` 为空的消息在发送层拒绝发送（与 agent-command 交付空文本语义对齐），调用方收到明确的发送失败。
- 文本截断（`toQQPayload` 的 `maxTextLen` 与 `openapi` 错误摘要）按码点/代理对边界裁剪并把孤立代理项替换为 U+FFFD，不残留代理码元；`0x14+faceId` 已废弃（仅 `decodeFaceChars` 用于读取历史日志）。

## 附件入站（044）

QQ 官方事件中的 `attachments[]`（图片/文件等）在入站边界解析为结构化附件并随 `Message.attachments` 透传，供多模态链路消费。解析/安全下载/resolver 实现位于 `@roost/qq-media`（`src/attachments.ts`、`src/attachment-resolver.ts`），本包原样再导出以保持 API 兼容，同时使 adapter 源码保持在 manifest 预算（≤1200 行）内：

- **解析与占位**：每条消息最多取前 8 个附件（`ATTACHMENT_MAX_COUNT=8`），畸形条目跳过不崩溃。文件名经消毒（剥离控制字符/路径分隔符、上限 64 字符）。文本占位按 `content_type` 生成（`[图片: 名称]`/`[文件: 名称]`/`[语音]`/`[视频]`/`[附件: 名称]`）并追加到消息文本段；**纯附件消息**（`content` 为空）也会携带占位段正常触发。历史/日志只保存占位文本，不保存任何二进制。
- **URL 安全校验**（fail-closed）：仅接受 `https://`、无 userinfo、无端口的 URL，且主机必须命中 `attachments.hostAllowlist`（默认 `multimedia.nt.qq.com.cn`，精确或子域名匹配）。校验失败时附件不携带可下载 URL，仅保留占位。
- **安全下载**（懒执行，由 `attachments.resolve@1` 服务在当前轮触发）：`AbortController` 超时（默认 10000ms）、`Content-Length` 预检 + 增量读取超限即中止（图片默认 5MB、文件默认 1MB）、重定向 `manual` 逐跳校验（最多 2 跳，每跳重新过白名单）、图片按魔数嗅探 MIME（PNG/JPEG/GIF/WebP），HTML/SVG/脚本伪装拒绝；**全程内存、不落盘**。下载成功后经 `files.store@1` 以 `kind:"inbound-attachment"` 入库，`retain` 挂 `refKind:"message"`/`refId:msgId` 消息引用（TTL 7 天、上限 10000 条的 filestore 策略）；入库失败仅记日志并降级为占位，不阻断回复。
- **模型可见**：图片附件经 agent-command 转为 data URL 图像段交给具备视觉能力的模型；文本类文件做有界提取（控制字符/双向字符消毒 + 码点截断）并以不可信数据包裹（R-010 注入边界）。`attachments.mode: "off"` 时跳过全部下载与解析，仅保留占位文本。

## 限制

首期支持文本消息收发与 Markdown 内联系统表情出站，覆盖私聊与群 @ 两种场景；不支持用户上传图片/语音/视频/文件等其他媒体上传（`mediaUpload: false`，043 起表情直链亦不需要上传；入站附件的解析与安全下载见「附件入站（044）」），不支持频道（guild）全量事件、按钮与键盘、消息撤回 API（`recall` 声明为 `false`，待实现撤回接口后再开启）。网关在发送心跳后若超过 `heartbeatTimeoutMs` 未收到 ACK 或任何合法下行消息，会关闭旧 socket 并按指数退避重连；模块卸载（含连接未完成时的卸载）会立即关闭迟到连接、不注册服务且不残留定时器。真实联调需要有效的 QQ 开放平台凭据，单元测试全部使用 mock，不访问真实网络。

## 场景覆盖

场景测试在沙箱适配器中验证私聊与群 @ 回显行为，覆盖正常、边界、权限拒绝/静默、故障降级、模块交互五类场景：

| 场景 id | 类别 | 文件 | 说明 |
|---|---|---|---|
| `SC-ADAPTER-QQ-001` | 正常 | `scenarios/adapter-qq-official/echo-private.scenario.yaml` | 私聊文本回显 |
| `SC-ADAPTER-QQ-002` | 正常 | `scenarios/adapter-qq-official/echo-group-at.scenario.yaml` | 群 @ 文本回显，校验 `channel.type: group` 与 `sender` |
| `SC-ADAPTER-QQ-003` | 边界 | `scenarios/adapter-qq-official/echo-boundary-empty.scenario.yaml` | 空内容回显 |
| `SC-ADAPTER-QQ-004` | 边界 | `scenarios/adapter-qq-official/echo-boundary-multiline.scenario.yaml` | 多行文本与两条回复顺序 |
| `SC-ADAPTER-QQ-005` | 权限拒绝/静默 | `scenarios/adapter-qq-official/echo-silent-no-handler.scenario.yaml` | 无处理模块时静默（占位；当前无权限模型，0.1 权限模型落地后替换为真实拒绝场景，R-003） |
| `SC-ADAPTER-QQ-006` | 故障降级 | `scenarios/adapter-qq-official/echo-degrade-send-error.scenario.yaml` | `given.sendError: once` 首次发送失败被吞掉，第二条正常回显 |
| `SC-ADAPTER-QQ-007` | 模块交互 | `scenarios/adapter-qq-official/echo-interaction-routing.scenario.yaml` | c2c 与 groupAt 交替的会话路由 |

`SC-ADAPTER-QQ-005` 为权限拒绝类别的占位场景：当前尚无权限模型，仅验证无处理模块时静默。R-004 表情解析/出站规范化已在适配器边界实现并有单元测试覆盖，场景登记与真机表情回显冒烟由后续批次处理。

## 测试

```sh
pnpm build
pnpm test
```

仅运行本包测试：

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
