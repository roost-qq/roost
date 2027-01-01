---
id: PKG-RUNTIME-EN
title: "@roost/runtime Shared Runtime Assembly and Configuration Layer"
lang: en
type: readme
status: active
updated: 2027-01-01
tags: [runtime, config, assembly, redaction]
summary: Shared runtime assembly for CLI/WebUI/sandbox: environment validation and redacted summary, host-node+SQLite+session+provider+agent-command+adapters, bounded readiness, reverse cleanup and local send/reply bridge.
related: [PKG-RUNTIME, PKG-UI-CLI-EN, PKG-ADAPTER-LOCAL-EN]
---

# @roost/runtime

## Purpose

`@roost/runtime` is the shared 0.1 runtime assembly and configuration layer (a library package, not a kernel module; it never imports `node:fs`/`node:sqlite`/`node:path` and opens databases only through the `@roost/host-node` Host API). `roost chat`, `roost run` and the upcoming `ui-web`, `roost serve` and `roost sandbox` (030) reuse the same assembly so all surfaces run on the same kernel behavior.

## `loadRuntimeConfig({ env, mode, overrides? })`

- `mode` accepts only `"qq" | "local"`. Any `ROOST_*` variable in `env` outside the allowlist below is rejected with `ROOST-E-RUNTIME-002` (never silently ignored; no legacy config compatibility).
- `overrides` take precedence over matching `env` values. `adapters` may be `["local"]`, `["qq"]` or `["local", "qq"]` (for 030 multi-channel reuse); defaults are `["qq"]` for `qq` mode and `["local"]` for `local` mode.

### Full environment variable table

| Variable | Required when | Default | Validation / notes |
|---|---|---|---|
| `ROOST_AI_BASE_URL` | always | — | http/https URL with host, no `?`/`#`; trailing slashes stripped; requests go to `${baseUrl}/chat/completions` |
| `ROOST_AI_API_KEY` | always | — | non-empty string; added to agent `secrets`, never in summary or errors |
| `ROOST_AI_MODEL` | always | — | non-empty string; passed to provider and agent |
| `ROOST_AI_TIMEOUT_MS` | optional | provider default 60000 | positive integer |
| `ROOST_AI_MAX_RETRIES` | optional | provider default 2 | non-negative integer |
| `ROOST_AI_VISION` | optional | `auto` | Vision negotiation (044): `auto` (send multimodal content when the request carries images) or `off` (replace image parts with their alt-text placeholder noting the model lacks vision; images are never silently dropped); other values are rejected (`ROOST-E-RUNTIME-002`); exposed as summary `aiVision` |
| `ROOST_QQ_APP_ID` | when `qq` adapter enabled | — | non-empty string (not a secret; appears in listening output) |
| `ROOST_QQ_CLIENT_SECRET` | when `qq` adapter enabled | — | non-empty string; added to `secrets`, never exposed |
| `ROOST_QQ_FACE_IMAGES` | optional | `auto` | Face outbound mode: `auto` (one Markdown `msg_type=2` message inlining direct-link small images) or `off` (explicitly disables face outbound, stripping all marks to plain text with no requests other than QQ API); other values are rejected (`ROOST-E-RUNTIME-002`) |
| `ROOST_QQ_FACE_IMAGE_SIZE` | optional | `20` | Inline Markdown face image edge length (integer 8–32; `002`/float/out-of-range/non-numeric rejected with code 002); exposed as summary `qqFaceImageSize`. `ROOST_QQ_FACE_IMAGE_DIR` was removed and now rejects as an unknown variable (043 has no local face assets) |
| `ROOST_STICKER_GALLERY` | optional | `off` | Optional sticker gallery module switch: `off` (default, not mounted) or `auto` (mounts `sticker-gallery`, listens to inbound images and collects them into `files.store@1`); other values are rejected (`ROOST-E-RUNTIME-002`); exposed as summary `stickerGallery` and in `modules` |
| `ROOST_STICKER_GALLERY_MAX_PER_HOUR` | optional | `30` | Gallery hourly collection cap (positive integer); exposed as summary `stickerMaxPerHour`; effective only when the module is mounted |
| `ROOST_STICKER_GALLERY_MAX_ENTRIES` | optional | `500` | Gallery entry cap (positive integer); exposed as summary `stickerMaxEntries`; effective only when the module is mounted |
| `ROOST_DATA_DIR` | optional | `~/.roost` (resolved by host-node) | non-empty path; appears in summary `dataDir` when set |
| `ROOST_OWNERS` | optional | empty | comma-separated `platform:id` or raw id (e.g. `local:local-user`); entries non-empty, free of whitespace/control chars and valid identity syntax |
| `ROOST_ADMINS` | optional | empty | same as `ROOST_OWNERS` |
| `ROOST_GROUP_DEFAULT_ENABLED` | optional | `true` | `true`/`false`/`1`/`0` |
| `ROOST_CHAT_BOT_ID` | optional | `local-bot` | non-empty, no whitespace/control chars; local adapter `id` equals default inbound `botId` |
| `ROOST_SYSTEM_PROMPT` | optional | agent-command default | string (an empty/blank string only omits the default persona system message; the `[context]` source line is injected as its own system message by agent `sourceContext` (on by default) and is disabled via agent config `sourceContext.enabled=false`) |
| `ROOST_READY_TIMEOUT_MS` | optional | `15000` | positive integer milliseconds bounding startup/readiness wait |
| `ROOST_MESSAGES_ARCHIVE` | optional | `auto` | Full message archive (`messages@1`): `auto` (mount `messages-builtin`, default) or `off` (do not mount, create tables or listen to events); other values are rejected (`ROOST-E-RUNTIME-002`); exposed as summary `messagesArchive` |
| `ROOST_MESSAGES_RETENTION_DAYS` | optional | `90` | Archive retention in days (integer 0–36500); `0` disables age expiry; invalid values fail with `002` without echoing the raw value; exposed as summary `messagesRetentionDays` |
| `ROOST_MESSAGES_MAX_ENTRIES` | optional | `100000` | Maximum archived rows (integer 0–10000000); `0` disables the entry cap; invalid values fail with `002` without echoing the raw value; exposed as summary `messagesMaxEntries` |

`summary` (`RuntimeConfigSummary`) fields: `mode`, `model`, `baseUrl` (only `scheme://host[:port]`, userinfo/path/query/hash stripped), `dataDir`, `owners` (count), `admins` (count), `adapters`, `groupDefaultEnabled`, `chatBotId`, `aiVision` (`auto`/`off`), `qqFaceImages` (`auto`/`off`), `qqFaceImageSize` (default 20), `messagesArchive` (`auto`/`off`), `messagesRetentionDays`, `messagesMaxEntries`, `stickerGallery` (`off`/`auto`), `stickerMaxPerHour` (default 30), `stickerMaxEntries` (default 500), `modules` (assembled module names; `messages-builtin` omitted when `messagesArchive=off`, `sticker-gallery` omitted when `stickerGallery=off`). The summary never contains `apiKey`, `clientSecret`, `Authorization` headers or chat content.

## `createRoostRuntime(options)`

- Input: pass `config` (from `loadRuntimeConfig`) or `env`/`mode`/`overrides` (loaded internally). Injectables: `fetchImpl` (model), `sleepImpl`, `now`, `logger` (written to stderr by callers), `adapterModule` (single-adapter override) or `adapterModules`/`adapterModuleConfigs` (per-adapter-id overrides), `qqOptions` (QQ socket/fetch test injection) and `readyTimeoutMs`. Overridden adapter modules also receive that adapter's default config (such as QQ `appId`/`clientSecret`); callers must not log them.
- Order: `createNodeHostRuntime({ dataDir })` → `ctx.provide("host@1", attachNodeFileBackend(host))` plus `closeAll` effect → `storage-sqlite` (`file: "roost.db"`) → `filestore` (always mounted, provides `files.store@1` with the default `file` backend under `dataDir/filestore`) → `session-builtin` (same `roost.db`, sharing via the 025 isolated module schema records) → `messages-builtin` (mounted when `ROOST_MESSAGES_ARCHIVE=auto`, same `roost.db`, after `session-builtin` and before `agent-command` so inbound/outbound listeners are ready; skipped with no tables created when `off`) → `ai-provider-openai-compatible` → `agent-command` (owners/admins/systemPrompt/groupDefault, `secrets` including AI key and QQ secret) → conditional `sticker-gallery` (only when `ROOST_STICKER_GALLERY=auto`, receiving hourly/entry limits and the redacted logger) → configured adapters (`localAdapterModule` and/or `qqOfficialModule`).
- Readiness: awaits all fiber `ready` promises, then checks each adapter service `adapter.<id>@1` and awaits `bot.ready` (QQ gateway READY) under one bounded deadline.
- Failure/timeout: runs `dispose()` (`ctx.dispose()` reverse disposal + `hostRuntime.closeAll()`) and rethrows `RuntimeError` (`ROOST-E-RUNTIME-003`, message redacted for secrets), leaving no listeners or open DB handles.
- Return contract (`RoostRuntime`, reused directly by 030):

| Field | Type / description |
|---|---|
| `ctx` / `kernel` | The same root kernel `Kernel` (`Context`) |
| `hostRuntime` | `NodeHostRuntime` (`host`, `closeAll()`) |
| `config` | Full resolved config (contains secrets; never publish); its `summary` reflects the actual `dataDir` |
| `summary` | Redacted config summary |
| `ready` | Resolved `Promise<void>` (`createRoostRuntime` returns only after readiness) |
| `fibers` | Snapshot of loaded fibers |
| `dispose()` | Idempotent async function returning the same promise on repeated calls; runs `ctx.dispose()` then `closeAll()` |
| `local?` | Present when the local adapter is loaded: `{ adapter, send(input): string, replies(listener): () => void }`. `send` emits local inbound and returns the message `id` synchronously; `replies` subscribes to outbound messages and returns an unsubscribe |
| `whenIdle()` | Awaits `agent@1` `whenIdle()` for tests and CLI turn ordering |
| `status()` | `{ ok:true, mode, state: "ready"|"disposed", summary, adapters, fibers }` (secret-free) |

## Error codes

- `ROOST-E-RUNTIME-001`: missing or blank required configuration.
- `ROOST-E-RUNTIME-002`: invalid config value, malformed `ROOST_OWNERS`/`ROOST_ADMINS`, unknown `ROOST_*` variable, unsupported mode/adapter list.
- `ROOST-E-RUNTIME-003`: module/database/adapter load failure or readiness/gateway READY timeout.

The CLI (`run`/`chat`) exits with code 1 for config or startup failures and code 2 for usage errors.
