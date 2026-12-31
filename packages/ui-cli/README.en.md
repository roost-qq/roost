---
id: PKG-UI-CLI-EN
title: "@roost/ui-cli Command-Line UI Module"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [ui, cli, catalog, audit, run, chat]
summary: Command-line UI module (kind ui) holding the command catalog, test audit and run/chat command implementations.
related: [PKG-UI-CLI, PKG-RUNTIME-EN, PKG-ADAPTER-LOCAL-EN]
---

# @roost/ui-cli

## Responsibilities

`@roost/ui-cli` is the Roost command-line UI module (`kind: ui`, L1). It owns the CLI command catalog (`catalog.ts`), the test and scenario audit (`audit.ts`), the `run`/`chat` command implementations (`agent-cli.ts`) and the `serve`/`sandbox` web command implementations (`web-cli.ts`). `@roost/cli` only runs `parseArgs` and thin dispatch. `uiCliModule` (`name: "ui-cli"`) is a minimal kernel module surface that registers no services and no listeners, with an empty `provides` list and size limits from `manifest.json` `budget`.

## Public exports

- Catalog: `CLI_COMMANDS`, `SCENARIO_IDS`, `buildCommandsDocument`, `renderCommandsJson`, `renderHelpLines`.
- Audit: `runAudit(options)`, `runAuditCli(options)` (`--tests` required, failure exit 1, usage errors 2).
- Run commands: `runRunCommand(options)`, `runChatCommand(options)`, `runAgentCli(command, options)`.
- Web commands: `runServeCommand(options)`, `runSandboxCommand(options)`, `createScenarioTools(options)` (serve/sandbox plus sandbox scenario discovery and running; see the `@roost/ui-web` README).
- Module: `uiCliModule`.

## `roost run`

- Mode `qq`: loads `@roost/runtime` (QQ adapter + AI + SQLite `roost.db` + sessions + agent-command) and waits for every fiber `ready` plus the gateway `bot.ready` with a bounded timeout (`ROOST_READY_TIMEOUT_MS`, default 15000 ms).
- Listening is printed only after readiness: text `roost run: listening as <appId>` or, with `--json`, one JSON line `{"ok":true,"event":"listening","mode":"qq","appId":...,"model":...,"dataDir":...}`. Runtime logs always go to stderr; secrets are never printed.
- Keeps running until SIGINT/SIGTERM, then runs idempotent `dispose()` (`ctx.dispose()` + `closeAll()`) and exits with code 0.
- Missing/invalid configuration or startup failure prints no listening line, writes `{ok:false,error:{code,message}}` (`--json`) or plain message text to stderr and exits 1. Codes: `ROOST-E-RUNTIME-001` (missing required config), `ROOST-E-RUNTIME-002` (invalid config), `ROOST-E-RUNTIME-003` (startup failure/timeout). Unknown commands/options keep `ROOST-E-CLI-001/003` with exit 2; extra positionals report `ROOST-E-CLI-003` with exit 2.

## `roost chat`

- Mode `local`: local private channel (platform `local`, default botId `local-bot`, sender `local-user`, channel `local`). By default no owner/admin is granted; `ROOST_OWNERS`/`ROOST_ADMINS` (comma-separated `platform:id` or raw id, e.g. `local:local-user`) grant explicitly. Unprivileged users can use `/help` and private `/reset` (`allowSelfReset` defaults to true); `/status`, `/on`, `/off` reply with permission denied until granted.
- Reads stdin line by line: skips blank lines and trims, removes NUL/control characters (keeps tab). Lines over 16384 characters are rejected to stderr with code `ROOST-E-CLI-005` and the session continues. `/exit`, EOF or SIGINT/SIGTERM closes the line source, disposes the runtime and exits 0.
- Lines are sent through `runtime.local.send({ text })` and awaited with `runtime.whenIdle()` so replies stay ordered. In text mode stdout contains bot replies only; logs and errors go to stderr.
- With `--json`, stdout is a JSON-lines event stream:
  - `{"ok":true,"event":"ready","mode":"local","summary":{...redacted...}}`
  - `{"ok":true,"event":"reply","id":"...","text":"...","timestamp":123}`
  - `{"ok":true,"event":"closed"}`
- Without AI configuration `chat` refuses to start with a structured error (`ROOST-E-RUNTIME-001`) and exit 1; it never fakes model replies or touches the network.
