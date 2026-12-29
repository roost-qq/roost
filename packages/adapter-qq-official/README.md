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

`fetchImpl` 与 `socketFactory` 为测试注入点，生产环境无需设置。

## 建议环境变量

后续 CLI 读取以下环境变量并注入模块配置：

- `ROOST_QQ_APP_ID` — 对应 `appId`
- `ROOST_QQ_CLIENT_SECRET` — 对应 `clientSecret`

## 事件与能力

- 支持入站事件：`GROUP_AT_MESSAGE_CREATE`（群 @）与 `C2C_MESSAGE_CREATE`（私聊），归一后经 `message.received` 交给内核；其余事件忽略。
- 出站：按 `channel.type` 调用群消息或私聊消息接口，`reply` 段映射为 `msg_id`。
- 能力声明服务 `adapter.qq-official.capabilities@1`：`markdown: false`、`buttons: false`、`recall: true`、`edit: false`、`mediaUpload: false`、`maxTextLen: 2000`、`rateLimit: 5`。
- 服务名：`adapter.qq-official@1`（机器人实例）、`adapter.qq-official.capabilities@1`（能力声明）。

## 限制

首期仅支持文本消息收发，覆盖私聊与群 @ 两种场景；不支持图片、语音、视频、文件等媒体上传，不支持频道（guild）全量事件、按钮与键盘、消息撤回 API。真实联调需要有效的 QQ 开放平台凭据，单元测试全部使用 mock，不访问真实网络。

## 测试

```sh
pnpm build
pnpm test
```

仅运行本包测试：

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
