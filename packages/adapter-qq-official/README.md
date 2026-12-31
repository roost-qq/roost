---
id: PKG-ADAPTER-QQ-OFFICIAL
title: "@roost/adapter-qq-official 官方 QQ 机器人适配器"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [adapter, qq-official]
summary: 基于 adapter@1 契约接入 QQ 官方机器人，首期支持私聊与群 @ 文本消息收发。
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

`fetchImpl`、`socketFactory` 与 `now`（时间源，默认 `Date.now`）为测试注入点，生产环境无需设置。

## 建议环境变量

后续 CLI 读取以下环境变量并注入模块配置：

- `ROOST_QQ_APP_ID` — 对应 `appId`
- `ROOST_QQ_CLIENT_SECRET` — 对应 `clientSecret`

## 事件与能力

- 支持入站事件：`GROUP_AT_MESSAGE_CREATE`（群 @）与 `C2C_MESSAGE_CREATE`（私聊），归一后经 `message.received` 交给内核；其余事件忽略。
- 入站 `content` 在适配器边界解析 `<faceType=...>` 表情标记为结构化 face 段（含 `faceType`/`faceId?`/`ext?` 原始字段与 `@roost/qq-face` 归一化的 `kind`/`name?`/`display`），文本按原顺序保留为 `text` 段；纯文本消息结果与既有 `[{type:"text", text}]` 一致。
- 出站：按 `channel.type` 调用群消息或私聊消息接口，`reply` 段映射为 `msg_id`；群消息携带 `msg_id` 时同时带 `msg_seq`。
- 能力声明服务 `adapter.qq-official.capabilities@1`：`markdown: false`、`buttons: false`、`recall: false`、`edit: false`、`mediaUpload: false`、`maxTextLen: 2000`、`rateLimit: 5`。
- 服务名：`adapter.qq-official@1`（机器人实例）、`adapter.qq-official.capabilities@1`（能力声明）。

## 群聊被动回复

QQ 官方群聊中，携带入站 `msg_id` 的消息属于被动回复，无需开启「机器人主动在群聊内发言」开关。适配器在每个连接闭包内按 `(群, 入站 msg_id)` 管理状态（私聊不记录），群消息出站按以下规则补齐：

- 入站 `msg_id` 去重：重复投递的同一 `msg_id` 不会重置计数或时间窗口；新的不同 `msg_id` 建立独立状态并成为该群最新自动回复目标。去重集合与状态表均有界清理。
- 自动被动回复窗口为入站后 5 分钟（300000 ms，含边界），每条入站消息最多 5 次自动回复；窗口过期或额度耗尽后发送不再带 `msg_id`/`msg_seq`（降级为普通群消息）。
- 发送前**同步原子预占**名额：同一 tick 并发发送最多 5 个获得被动回复资格，超出者按既有语义降级为不带 `msg_id` 的主动消息；发送失败归还名额（不消耗额度），发送成功才提交计数。
- `msg_seq` 从 1 开始按 `(群, msg_id)` 每次发送尝试递增，失败尝试也递增；`QQMessagePayload`/`QQOutboundPayload` 与 `openapi.ts` 透传该字段。
- 显式 `reply` 段指定的 `msg_id` 优先且不消耗自动回复额度，同样附带该 `msg_id` 对应的递增 `msg_seq`；显式目标不在跟踪状态时按既有行为透传并从 `msg_seq=1` 开始记录（状态有界）。
- 私聊行为不变（不补 `msg_id`/`msg_seq`）；适配器 `close()` 清理跟踪器状态。跟踪器公开方法 `recordInbound({ groupId, msgId })`、`reserveAutoReply({ groupId })`、`reserveExplicitReply({ groupId, msgId })`、`clear()` 均使用结构化对象参数。

## 表情语义（R-004）

- 入站解析：`<faceType=1,faceId="187",ext="...">` 先做结构化解析（支持单/双引号、引号内逗号与转义引号、任意属性顺序），再经 `@roost/qq-face` 归一化：`faceType=1`（系统小黄脸）以 base64 `ext` 中的官方名称为权威，缺失时按协议 `faceId` 查表，仍未知时安全占位 `【表情】`；`faceType=4/6`（表情包/超级表情）仅从 `ext` 取名（`[表情包: 名称]`/`[表情包]`），**绝不查小黄脸表**；未知/畸形 `faceType` 归一为 `kind:"unknown"`（`[表情]`）。未闭合或畸形标记（缺少 `>`、属性无 `=`、引号未闭合、标签内出现 `<` 等）原样保留为文本，不崩溃、不丢字；`ext` 非法/超长/含控制字符或尖括号时拒绝取名且不回显原始串。
- 模型可见语法：系统表情为 `【表情: 名称】`（全/半角冒号与空白容忍），表情包为 `[表情包: 名称]`/`[表情包]`（仅上下文，不可发送）。不再产生旧 `[face:<type>]` 占位；历史文本中的 `[face:N]` 在出站时清除。
- 出站编码：拼接文本段后由注入的 QQ codec（`@roost/qq-face`）把 `【表情: 名称】`（含别名）映射为 QQ 原生表情字符 `String.fromCharCode(0x14, faceId)`（协议 `faceId`，不是 `faceType`）；未知名称、表情包标记与半截标记直接丢弃，不残留字面量；合法残留原始 `<faceType=...>` 标签转换为其规范显示文本，畸形 `<faceType=` 前缀丢弃，保证出站 `content` 永不包含原始表情标记串。结构化 face 段同样按 `display`/`kind` 走该管线。
- Markdown / 不支持控制字符的通道：`toQQPayload` 传 `markdownSafe: true`（或 codec 声明 `markdownSafe`）时**剥离**全部表情标记而不注入 `0x14` 控制字符。
- 截断与空内容：`maxTextLen` 截断不切开代理对，也不切开 `0x14+faceId` 码元对（尾部悬挂 `0x14` 一并去除）；清洗后 `content` 为空的消息在发送层拒绝发送（与 agent-command 交付空文本语义对齐），调用方收到明确的发送失败。
- 文本截断（`toQQPayload` 的 `maxTextLen` 与 `openapi` 错误摘要）按码点/代理对边界裁剪并把孤立代理项替换为 U+FFFD，不残留代理码元。`0x14+faceId` 官方文档未作规定，标注为真机实测/社区口径（NapCat），待真机复测确认。

## 限制

首期仅支持文本消息收发，覆盖私聊与群 @ 两种场景；不支持图片、语音、视频、文件等媒体上传，不支持频道（guild）全量事件、按钮与键盘、消息撤回 API（`recall` 声明为 `false`，待实现撤回接口后再开启）。网关在发送心跳后若超过 `heartbeatTimeoutMs` 未收到 ACK 或任何合法下行消息，会关闭旧 socket 并按指数退避重连；模块卸载（含连接未完成时的卸载）会立即关闭迟到连接、不注册服务且不残留定时器。真实联调需要有效的 QQ 开放平台凭据，单元测试全部使用 mock，不访问真实网络。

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

`SC-ADAPTER-QQ-005` 为权限拒绝类别的占位场景：当前尚无权限模型，仅验证无处理模块时静默。R-004 表情解析/出站规范化已在适配器边界实现并有单元测试覆盖，场景登记与真机表情回显冒烟由主会话/023 后续处理。

## 测试

```sh
pnpm build
pnpm test
```

仅运行本包测试：

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
