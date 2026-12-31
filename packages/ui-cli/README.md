---
id: PKG-UI-CLI
title: "@roost/ui-cli 命令行界面模块"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [ui, cli, catalog, audit, run, chat]
summary: 命令行界面模块（kind ui）：命令目录单一来源、tests-audit 审计、run/chat 命令实现与薄分发支撑。
related: [PKG-UI-CLI-EN, PKG-RUNTIME, PKG-ADAPTER-LOCAL]
---

# @roost/ui-cli

## 职责

`@roost/ui-cli` 是 Roost 的命令行界面模块（`kind: ui`，L1）：承载 CLI 命令目录（`catalog.ts`）、测试与场景审计（`audit.ts`）、`run`/`chat` 两个运行命令的实现（`agent-cli.ts`）以及 `serve`/`sandbox` 两个 Web 命令的实现（`web-cli.ts`）。`@roost/cli` 仅负责 `parseArgs` 参数解析与薄分发；`uiCliModule`（`name: "ui-cli"`）为最小内核模块表面，不注册服务、不监听事件，`provides` 为空，规模受 `manifest.json` `budget` 约束。

## 公开导出

- 目录：`CLI_COMMANDS`、`SCENARIO_IDS`、`buildCommandsDocument`、`renderCommandsJson`、`renderHelpLines`。
- 审计：`runAudit(options)`、`runAuditCli(options)`（`--tests` 必需，失败退出码 1，参数错误 2）。
- 运行命令：`runRunCommand(options)`、`runChatCommand(options)`、`runAgentCli(command, options)`。
- Web 命令：`runServeCommand(options)`、`runSandboxCommand(options)`、`createScenarioTools(options)`（serve/sandbox 与 sandbox 场景发现/运行，见 `@roost/ui-web` README）。
- 模块：`uiCliModule`。

## `roost run`

- 模式 `qq`：加载 `@roost/runtime`（QQ 适配器 + AI + SQLite `roost.db` + session + agent-command），等待全部 fiber `ready` 与网关 `bot.ready`（有界超时，默认 `ROOST_READY_TIMEOUT_MS` / 15000ms）。
- 就绪后才输出 listening：默认文本 `roost run: listening as <appId>`；`--json` 输出单行 `{"ok":true,"event":"listening","mode":"qq","appId":...,"model":...,"dataDir":...}`，不含任何密钥。运行期日志始终写 stderr。
- 持续等待 SIGINT/SIGTERM：收到后执行幂等 `dispose()`（`ctx.dispose()` + `closeAll()`）并以退出码 0 结束。
- 配置缺失/非法或启动失败：stdout 不输出 listening，stderr 输出 `{ok:false,error:{code,message}}`（`--json`）或纯文本 message，退出码 1。错误码：缺必需配置 `ROOST-E-RUNTIME-001`，配置值非法 `ROOST-E-RUNTIME-002`，启动失败/超时 `ROOST-E-RUNTIME-003`。未知命令/未知选项沿用 `ROOST-E-CLI-001/003` 退出码 2；多余位置参数报 `ROOST-E-CLI-003` 退出码 2。

## `roost chat`

- 模式 `local`：本地私聊通道（平台 `local`，默认 botId `local-bot`、sender `local-user`、通道 `local`），默认不授予 owner/admin 权限；`ROOST_OWNERS`/`ROOST_ADMINS`（逗号分隔 `platform:id` 或纯 id，如 `local:local-user`）显式授予。默认普通用户可用 `/help` 与私聊 `/reset`（`allowSelfReset` 默认 true），`/status`、`/on`、`/off` 返回无权限提示；授予 owner/admin 后可用。
- stdin 按行读取：跳过空行并 `trim`；去除 NUL 等控制字符（保留制表符）；单行超过 16384 字符拒绝该条并写 stderr 错误 `ROOST-E-CLI-005`（继续会话）。`/exit`、EOF 或 SIGINT/SIGTERM 触发有序退出：关闭行源、清理 runtime 并退出码 0。
- 逐行送入 `runtime.local.send({ text })` 并等待 `runtime.whenIdle()`，保证回复按序输出。文本模式 stdout 只打印机器人回复正文，日志与错误写 stderr。
- `--json` stdout 为逐行 JSON 事件流：
  - `{"ok":true,"event":"ready","mode":"local","summary":{...脱敏摘要...}}`
  - `{"ok":true,"event":"reply","id":"...","text":"...","timestamp":123}`
  - `{"ok":true,"event":"closed"}`
- 无 AI 配置时拒绝启动，输出结构化错误（`ROOST-E-RUNTIME-001`）并退出码 1，不伪造模型回复、不联网。
