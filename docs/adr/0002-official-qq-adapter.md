---
id: ADR-0002
title: ADR-0002 官方 QQ 机器人适配器（adapter-qq-official）
lang: zh-CN
type: adr
status: active
updated: 2026-12-30
tags: [adr, adapter, qq-official]
summary: adapter-qq-official 是 kind 为 adapter 的模块，首期仅实现 QQ 官方机器人；分层与账号模型参考 aurabot V2 适配器做法，基于 Roost 的 adapter@1 契约。
related: [ADR-0002-EN]
---

# ADR-0002 官方 QQ 机器人适配器（adapter-qq-official）

## 背景

首个平台适配目标是 QQ 官方机器人（QQ 开放平台）。适配器需以内核模块形式接入，统一入站事件与出站消息，供对话、人格、记忆等功能模块复用，不把平台差异泄漏到上层。

## 参考做法（aurabot V2 适配器）

- 以 `AdapterSpec` 描述平台：`platform`、`name`、`events`、`connect(rawConfig, runtime)`；每个机器人账号对应一个连接实例。
- 分层：`AccessTokenProvider`（获取与刷新 access token）、`QQOpenApi`（REST 封装）、`QQGateway`（WebSocket 网关、鉴权、心跳、重连、intents）、`QQOfficialBot`（消息收发、媒体渲染）、`plugin`（注册与账号配置）。
- 入站事件归一为统一消息模型后交给内核；出站消息由适配器按平台能力转换。

## 决策

1. `adapter-qq-official` 为 `kind: adapter` 模块，声明 `provides: ["adapter@1", "platform:qq-official"]`，实现 `@roost/sdk` 的 `AdapterSpec` / `AdapterBot` 契约。
2. 目录分层：`access-token`、`gateway`、`openapi`、`inbound`（事件转 `Message`）、`outbound`（`Message` 转平台消息体，含 Markdown 降级、键盘、分片）、`plugin`（挂载内核、账号配置与生命周期）。
3. 能力声明 `capabilities`：`markdown`、`buttons`、`recall`、`edit`、`mediaUpload`、`maxTextLen`、`rateLimit`；功能模块按能力降级。
4. 凭据（`appId`、`clientSecret`）由内核密钥保管注入，不写入日志与导出报告。
5. **首期只实现 QQ 官方机器人**；OneBot、Telegram、Satori 等后续以同一 `adapter@1` 契约新增独立模块，不在本模块内做多平台分支。
6. 参考 aurabot V2（MIT）的分层方式与目录命名，按 MPL-2.0 重写实现；归属信息在发布阶段的 `CREDITS.json` 生成物中保留（当前仓库未内嵌第三方代码，`CREDITS.json` 随首次含第三方组件的发布生成）。

## 影响

- 阶段 0 验证项①以 QQ 私聊与群 @ 回显为准。
- 新增平台只需新增 adapter 模块，不改内核与功能模块。
