---
id: PKG-ADAPTER-QQ-OFFICIAL
title: "@roost/adapter-qq-official 官方 QQ 机器人适配器"
lang: zh-CN
type: readme
status: active
updated: 2026-12-30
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

`fetchImpl`、`socketFactory` 与 `now`（时间源，默认 `Date.now`）为测试注入点，生产环境无需设置。

## 建议环境变量

后续 CLI 读取以下环境变量并注入模块配置：

- `ROOST_QQ_APP_ID` — 对应 `appId`
- `ROOST_QQ_CLIENT_SECRET` — 对应 `clientSecret`

## 事件与能力

- 支持入站事件：`GROUP_AT_MESSAGE_CREATE`（群 @）与 `C2C_MESSAGE_CREATE`（私聊），归一后经 `message.received` 交给内核；其余事件忽略。
- 出站：按 `channel.type` 调用群消息或私聊消息接口，`reply` 段映射为 `msg_id`。
- 能力声明服务 `adapter.qq-official.capabilities@1`：`markdown: false`、`buttons: false`、`recall: true`、`edit: false`、`mediaUpload: false`、`maxTextLen: 2000`、`rateLimit: 5`。
- 服务名：`adapter.qq-official@1`（机器人实例）、`adapter.qq-official.capabilities@1`（能力声明）。

## 群聊被动回复

QQ 官方群聊中，携带入站 `msg_id` 的消息属于被动回复，无需开启「机器人主动在群聊内发言」开关。适配器在每个连接闭包内按群记录最近一条 `GROUP_AT_MESSAGE_CREATE` 入站消息的 `msg_id`（私聊不记录），并在群消息出站时按以下规则补齐：

- 仅在 `channel.type: group` 且消息体未显式携带 `msg_id` 时补齐；显式 `reply` 段优先，不消耗自动回复额度。
- 被动回复窗口为入站后 5 分钟（300000 ms，含边界），同一条入站消息最多自动回复 5 次；新入站群消息会替换记录并重置计数。
- 只有发送成功的自动回复消耗额度；发送失败不消耗，重试仍可使用同一 `msg_id`。
- 私聊、其他群、超出窗口或超过次数的群发送行为不变，不补 `msg_id`。

## 限制

首期仅支持文本消息收发，覆盖私聊与群 @ 两种场景；不支持图片、语音、视频、文件等媒体上传，不支持频道（guild）全量事件、按钮与键盘、消息撤回 API。真实联调需要有效的 QQ 开放平台凭据，单元测试全部使用 mock，不访问真实网络。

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

`SC-ADAPTER-QQ-005` 为权限拒绝类别的占位场景：当前尚无权限模型，仅验证无处理模块时静默；R-003 对应的表情文本修复与 0.1 权限模型落地后再补充真实场景。

## 测试

```sh
pnpm build
pnpm test
```

仅运行本包测试：

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
