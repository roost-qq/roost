---
id: PKG-UI-WEB
title: "@roost/ui-web Web 界面模块"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [ui, web, http, sse, sandbox, headless]
summary: Web 界面模块（kind ui）：零依赖静态前端 + Node 内置 http/SSE 服务端，serve 本地对话与 sandbox 隔离沙箱（含 headless 协议）。
related: [PKG-UI-WEB-EN, PKG-RUNTIME, PKG-UI-CLI]
---

# @roost/ui-web

## 职责

`@roost/ui-web` 是 Roost 的 Web 界面模块（`kind: ui`）：提供零外部依赖的静态前端（手写 HTML/CSS/ES module，无 CDN、无构建步骤、无第三方库）与基于 Node 内置 `node:http` 的服务端（JSON API + SSE 事件流 + 静态资源）。通过 `@roost/runtime` 与 CLI `chat`/`run` 共用同一内核装配与配置语义。

## 公开导出

- 服务端：`createUiWebServer(options)`、`startUiWebServer(options)`（接受注入 `runtime`、`port`（默认 8787，`0` 由系统选端口）、`assetsDir`、`mode`（`web`/`sandbox`）、`logger`、`heartbeatMs`、`sandbox` 场景工具；监听地址固定 `127.0.0.1`）。
- API 校验：`parseChatMessageBody`、`parseResetBody`、`deliverChatMessage`、`statusPayload`、`registryPayload`。
- 事件：`subscribeRuntimeEvents`、`createRuntimeEventLog`、`SseHub`、`formatSseEvent`。
- 沙箱：`createSandboxRuntime`、`createSandboxSession`、`createFakeProviderFetch`（确定性假 provider，不触网）。
- Headless：`createSandboxHeadless({ session, input, output })`。
- 静态资源：`readStaticAsset`、`resolveStaticPath`、`DEFAULT_SECURITY_HEADERS`。
- 模块表面：`uiWebModule`（不注册服务、不监听事件）。

## HTTP API（`/api/v1/*`）

| 路径 | 方法 | 说明 |
|---|---|---|
| `/api/v1/status` | GET | 脱敏运行状态（不含密钥/凭据） |
| `/api/v1/ui/registry` | GET | 已启用 UI 贡献清单（`uiApi: 1`） |
| `/api/v1/chat/messages` | POST | `{text, channelId?, senderId?}` → 经 runtime local 桥接送入内核；回复经 SSE 推送 |
| `/api/v1/chat/reset` | POST | 内部发送 `/reset`，保持 agent-command 同一权限语义 |
| `/api/v1/events` | SSE | `ready`/`status`/`message`/`error` + 心跳注释行 |
| `/api/v1/sandbox/*` | GET/POST | 仅 `mode: "sandbox"`：事件摘要、场景清单、场景运行 |

安全边界：仅监听 `127.0.0.1`；POST 校验 `Content-Type: application/json`；带 `Origin` 时仅允许本机同源；不开放 CORS；CSP `default-src 'self'`；请求体上限 64KB；未知路由 404、方法不允许 405、JSON 解析失败 400 均为结构化 `{ok:false,error:{code,message}}`；所有日志与错误响应不含密钥与消息正文。

## `roost serve` / `roost sandbox`

- `roost serve [--port <n>] [--json]`：本地 WebUI 对话服务，与 `chat` 相同的 `ROOST_*` 配置；缺 AI 配置退出 1 且不监听。
- `roost sandbox [--port <n>] [--headless] [--scenario <id|path>] [--data-dir <dir>] [--json]`：完全隔离的沙箱（固定假 provider、独立数据目录、不读取真实凭据、不触网）；`--headless` 时 stdin/stdout 逐行 JSON 协议（`send_message`、`inspect_events`、`inspect_store`、`snapshot`、`restore`、`reset`、`list_scenarios`、`run_scenario`），EOF 退出 0。

详见 `docs/commands.json` 与 `roost serve --help`。
