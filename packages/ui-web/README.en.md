---
id: PKG-UI-WEB-EN
title: "@roost/ui-web Web UI module"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [ui, web, http, sse, sandbox, headless]
summary: Web UI module (kind ui): zero-dependency static frontend + Node built-in http/SSE server; serve local chat and sandbox mode with a headless protocol.
related: [PKG-UI-WEB, PKG-RUNTIME, PKG-UI-CLI]
---

# @roost/ui-web

## Responsibility

`@roost/ui-web` is the Roost web UI module (`kind: ui`): a zero-dependency static frontend (hand-written HTML/CSS/ES modules, no CDN, no build step, no third-party libraries) plus a server built on Node's built-in `node:http` (JSON API + SSE stream + static assets). It shares the same kernel assembly and configuration semantics as CLI `chat`/`run` via `@roost/runtime`.

## Exports

- Server: `createUiWebServer(options)`, `startUiWebServer(options)` (accepts an injected `runtime`, `port` (default 8787, `0` picks an ephemeral port), `assetsDir`, `mode` (`web`/`sandbox`), `logger`, `heartbeatMs` and `sandbox` scenario tools; the bind address is fixed to `127.0.0.1`).
- API validation: `parseChatMessageBody`, `parseResetBody`, `deliverChatMessage`, `statusPayload`, `registryPayload`.
- Events: `subscribeRuntimeEvents`, `createRuntimeEventLog`, `SseHub`, `formatSseEvent`.
- Sandbox: `createSandboxRuntime`, `createSandboxSession`, `createFakeProviderFetch` (deterministic fake provider, never touches the network).
- Headless: `createSandboxHeadless({ session, input, output })`.
- Static assets: `readStaticAsset`, `resolveStaticPath`, `DEFAULT_SECURITY_HEADERS`.
- Module surface: `uiWebModule` (registers no services, listens to no events).

## HTTP API (`/api/v1/*`)

| Path | Method | Purpose |
|---|---|---|
| `/api/v1/status` | GET | Redacted runtime status (no secrets or credentials) |
| `/api/v1/ui/registry` | GET | Enabled UI contribution list (`uiApi: 1`) |
| `/api/v1/chat/messages` | POST | `{text, channelId?, senderId?}` → kernel via the runtime local bridge; replies are pushed over SSE |
| `/api/v1/chat/reset` | POST | Internally sends `/reset`, preserving agent-command permission semantics |
| `/api/v1/events` | SSE | `ready`/`status`/`message`/`error` + heartbeat comment lines |
| `/api/v1/sandbox/*` | GET/POST | Only in `mode: "sandbox"`: event summary, scenario list, scenario run |

Security posture: binds to `127.0.0.1` only; API and static dispatch (including SSE) verify a Host allow-list first — only `127.0.0.1:<port>`, `localhost:<port>` and `[::1]:<port>` (`<port>` = the actual listening port) are accepted; a missing, malformed, external, wrong-port, userinfo-bearing or comma-joined Host is rejected with a structured 403 (`ROOST-E-WEB-010`, fail-closed; `X-Forwarded-*` headers are never trusted); POST requires `Content-Type` to match `application/json` exactly (case/whitespace tolerant, valid parameters such as `charset=utf-8` allowed, `+json` subtypes and malformed parameters rejected with 415); when `Origin` is present only the local same-origin value is accepted; no CORS; CSP `default-src 'self'`; 64KB body limit; unknown routes 404, disallowed methods 405, JSON parse failures 400 — all structured `{ok:false,error:{code,message}}`; logs and error responses never contain secrets or message bodies.

## `roost serve` / `roost sandbox`

- `roost serve [--port <n>] [--json]`: local WebUI chat service with the same `ROOST_*` configuration as `chat`; missing AI configuration exits 1 without listening.
- `roost sandbox [--port <n>] [--headless] [--scenario <id|path>] [--data-dir <dir>] [--json]`: a fully isolated sandbox (fixed fake provider, isolated data directory, no real credentials read, no network); scenario modules share the same registry as `roost test:scenario` (`echo`, `agent-command`/`agent`); with `--headless` a line-delimited JSON stdin/stdout protocol (`send_message`, `inspect_events`, `inspect_store`, `snapshot`, `restore`, `reset`, `list_scenarios`, `run_scenario`), where `list_scenarios`/`run_scenario` are served by the scenario tools created at startup; EOF exits 0, a failed startup scenario (unknown scenario/module or failed assertions) exits 1. Sandbox session replies are attributed by an event-seq watermark: concurrent `send_message` calls each receive only their own replies, and event-log eviction (limit 1000) does not affect attribution.

See `docs/commands.json` and `roost serve --help`.
