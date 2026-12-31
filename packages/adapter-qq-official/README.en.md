---
id: PKG-ADAPTER-QQ-OFFICIAL-EN
title: "@roost/adapter-qq-official Official QQ Bot Adapter"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [adapter, qq-official]
summary: Connects to the official QQ bot platform through the adapter@1 contract, supporting C2C and group @ text messages in its first stage.
related: [PKG-ADAPTER-QQ-OFFICIAL, ADR-0002-EN]
---

# @roost/adapter-qq-official

## Purpose

`adapter-qq-official` is a Roost platform adapter module (`kind: adapter`) that connects to the official QQ bot platform (QQ Open Platform) through the `adapter@1` contract. It obtains access tokens, maintains the WebSocket gateway connection, normalizes inbound events into the unified `Message` model, and converts outbound `Message` values into QQ official message payloads.

## Configuration fields

| Field | Type | Required | Description |
|---|---|---|---|
| `appId` | `string` | Yes | AppID of the QQ Open Platform bot |
| `clientSecret` | `string` | Yes | AppSecret of the QQ Open Platform bot; never log or report it |
| `intents` | `number` | No | Gateway intents bitmask, defaults to `1 << 25` (group and C2C events) |
| `wsUrl` | `string` | No | Explicit gateway URL; must use `wss://`, otherwise `GET /gateway` is called |
| `apiBase` | `string` | No | OpenAPI base URL, defaults to `https://api.sgroup.qq.com` |
| `tokenEndpoint` | `string` | No | Access token endpoint, defaults to `https://bots.qq.com/app/getAppAccessToken` |
| `heartbeatTimeoutMs` | `number` | No | Gateway heartbeat ACK timeout in milliseconds, defaults to `45000`; on timeout the old socket is closed and reconnected with backoff |
| `faceImages` | `"auto" \| "off"` | No | Face image outbound mode: `auto` (default, on-demand download/upload of image faces) or `off` (strip all faces to plain text, no requests other than QQ API); maps to `ROOST_QQ_FACE_IMAGES` |
| `faceImageDir` | `string` | No | Local face image directory (`<faceId>.png` / `<faceId>.jpg` override, highest priority); maps to `ROOST_QQ_FACE_IMAGE_DIR` |
| `dataDir` | `string` | No | Root for the face image disk cache (`<dataDir>/qq-face-images`); injected from Host API `host.dataDir` in production |

`fetchImpl`, `socketFactory`, `now` (clock source, defaults to `Date.now`), `mediaFs` (binary filesystem port), `faceImageService`, `uploader` and `host` are test/embedding injection points and are not required in production.

## Suggested environment variables

A later CLI task reads these variables and injects them into the module configuration:

- `ROOST_QQ_APP_ID` — maps to `appId`
- `ROOST_QQ_CLIENT_SECRET` — maps to `clientSecret`

## Events and capabilities

- Supported inbound events: `GROUP_AT_MESSAGE_CREATE` (group @) and `C2C_MESSAGE_CREATE` (C2C), normalized and delivered to the kernel via `message.received`; all other events are ignored.
- Inbound `content` parses `<faceType=...>` face markup at the adapter boundary into structured face segments (raw `faceType`/`faceId?`/`ext?` fields plus `kind`/`name?`/`display` normalized by `@roost/qq-face`) while keeping text in order as `text` segments; plain-text messages keep the existing `[{type:"text", text}]` shape.
- Outbound: group or C2C message endpoints are selected by `channel.type`; a `reply` segment maps to `msg_id`, and group payloads carrying `msg_id` also carry `msg_seq`. Text and system faces are sent as ordered parts: text as `msg_type:0`, system faces after upload through `@roost/qq-media` as `msg_type:7` (`media:{file_info}`, `content:" "`); image parts also consume the passive-reply quota and increment `msg_seq`.
- Capability service `adapter.qq-official.capabilities@1`: `markdown: false`, `buttons: false`, `recall: false`, `edit: false`, `mediaUpload: true` (face images only), `maxTextLen: 2000`, `rateLimit: 5`.
- Service names: `adapter.qq-official@1` (bot instance) and `adapter.qq-official.capabilities@1` (capability declaration).

## Group passive replies

In official QQ groups, a message carrying an inbound `msg_id` is a passive reply and does not require the "allow the bot to speak proactively in group chats" switch. Each connection closure tracks state per `(group, inbound msg_id)` (C2C messages are not tracked) and fills outbound group messages under the following rules:

- Inbound `msg_id` dedup: redelivery of the same `msg_id` never resets counters or the time window; a new distinct `msg_id` establishes independent state and becomes the group's latest automatic target. Both the dedup set and state tables are bounded.
- The passive reply window is 5 minutes (300000 ms, anchored to the message receive time, inclusive) with at most 5 passive replies per inbound message; **automatic and explicit `reply` sends share the same quota and window** (matching the official send API's 5-replies/5-minutes limit), and expired windows or exhausted quotas degrade to proactive group messages without `msg_id`/`msg_seq`.
- Before sending, a passive slot is **reserved synchronously and atomically**: concurrent sends in the same tick get at most 5 passive slots, and excess sends degrade to proactive messages without `msg_id`; failed sends release the slot (no quota consumed) while successful sends commit it.
- `msg_seq` starts at 1 and increments per send attempt for each `(group, msg_id)`, including failed attempts; `QQMessagePayload`/`QQOutboundPayload` and `openapi.ts` forward the field.
- An explicit `reply` segment takes precedence but consumes the shared quota under the same window like automatic replies; an untracked, expired or exhausted explicit target **fails safe**: the send proceeds without `msg_id`/`msg_seq` (proactive degradation, logged) and state is never silently re-created or `msg_seq` reset. Eviction burns a seq watermark so re-recorded `msg_id`s resume it (no passive quota restored while the burned record may still be in-window); a `msg_id+msg_seq` pair never repeats.
- C2C sends are unchanged (no `msg_id`/`msg_seq`); adapter `close()` clears tracker state. The tracker's public methods `recordInbound({ groupId, msgId })`, `reserveAutoReply({ groupId })`, `reserveExplicitReply({ groupId, msgId })` (returns `undefined` when a passive reply is impossible), `availableReplies({ groupId, msgId })` and `clear()` all use structured object parameters.

## Face semantics (R-004)

- Inbound parsing: `<faceType=1,faceId="187",ext="...">` is parsed structurally first (single/double quotes, commas inside quotes, escaped quotes and arbitrary attribute order supported), then normalized by `@roost/qq-face`: `faceType=1` (system yellow face) treats the official name inside the base64 `ext` payload as authoritative, falls back to the code table by protocol `faceId` when missing, and degrades to the safe placeholder `【表情】` when still unknown; `faceType=4/6` (stickers/super faces) take their name only from `ext` (`[表情包: 名称]`/`[表情包]`) and **never consult the system face table**; unknown/malformed `faceType` normalizes to `kind:"unknown"` (`[表情]`). Unclosed or malformed markup (missing `>`, attribute without `=`, unclosed quote, `<` inside the tag, etc.) is preserved verbatim as text without crashing or losing characters; illegal/overlong `ext` payloads with control characters or angle brackets are rejected without echoing the raw string.
- Model-visible syntax: system faces are `【表情: 名称】` (full/half-width colon and whitespace tolerated); stickers are `[表情包: 名称]`/`[表情包]` (context only, never sendable). Legacy `[face:<type>]` placeholders are no longer produced; historical `[face:N]` text is removed on outbound.
- Image-face outbound (no more `0x14`): `【表情: 名称】` (aliases, full/half-width colon and whitespace) is planned by `@roost/qq-face` `planFaceOutbound` into ordered text/face segments; unknown names, sticker marks, truncated tails, bare `【表情】`, legacy `[face:N]` and raw `<faceType=...>` are cleaned/dropped, never emitting literal markup or `0x14` control characters. System faces fetch images on demand through `@roost/qq-media` (local directory override → `dataDir/qq-face-images` cache → whitelisted https QFace download `assets/qq_emoji/<faceId>/png/<faceId>.png`, 128×128; timeout, ≤512KB, ≤2048px, PNG/JPEG magic and matching content-type, redirect host whitelist, atomic write, disk cache bounds and failure negative cache), upload via `POST /v2/{groups|users}/{id}/files` (`file_type:1`, base64 `file_data`, `file_name`, `srv_send_msg:false`) and send as `msg_type:7` (`media:{file_info}`, `content:" "`); `file_info` is cached per scene+target by content hash in a bounded LRU and expires per the returned `ttl`. **Face images belong to Tencent and are never bundled with the repository or release artifacts**; they are downloaded on demand to the user's machine, and old/super faces without a QFace image degrade to plain text.
- Degradation and quota: with `ROOST_QQ_FACE_IMAGES=off`, unavailable/failed/timed-out/non-image/oversized assets, upload failures/malformed responses or image send failures, the face is dropped and adjacent text merges into one `msg_type:0` plain-text message (body text preserved, no retry storms, redacted error summaries); when image outbound is off no request other than QQ API is made. Within one passive reply (at most 5 replies per `msg_id`) text and image parts share the quota in order; when quota is short text is preserved and images are trimmed, and an exhausted quota degrades to a proactive text without `msg_id`; pure-face messages with no available image are rejected (no empty message).
- Markdown / control-char-unsafe channels: with `markdownSafe: true` (or a codec declaring `markdownSafe`) all face marks are **stripped** only, no images and no control characters are produced.
- Truncation and empty content: `maxTextLen` truncation never splits surrogate pairs and leaves no control characters; messages whose sanitized `content` is empty are rejected at the send layer (aligned with agent-command empty-text delivery semantics).
- Text truncation (`maxTextLen` in `toQQPayload` and OpenAPI error summaries) cuts on code-point/surrogate-pair boundaries and replaces lone surrogates with U+FFFD, never leaving lone surrogate code units; `0x14+faceId` is retired (`decodeFaceChars` remains for reading legacy logs only).

## Limitations

The first stage supports text messaging and image-face outbound, covering C2C and group @ conversations. General media upload (user images, voice, video, files), full guild events, buttons and keyboards, and message recall APIs are not supported (`recall` is declared `false` until a recall API lands). If no heartbeat ACK or any legal downstream payload arrives within `heartbeatTimeoutMs` after sending a heartbeat, the gateway closes the old socket and reconnects with exponential backoff. Module unload, including unload before connect completes, closes any late connection, registers no service, leaves no timers behind, aborts in-flight image downloads and clears the upload cache. Live integration requires valid QQ Open Platform credentials; unit tests use mocks exclusively and never touch the network.

## Scenario coverage

Scenario tests exercise C2C and group @ echo behavior in the sandbox adapter, covering all five scenario categories: normal, boundary, permission denial/silence, failure degradation, and module interaction.

| Scenario id | Category | File | Description |
|---|---|---|---|
| `SC-ADAPTER-QQ-001` | Normal | `scenarios/adapter-qq-official/echo-private.scenario.yaml` | C2C text echo |
| `SC-ADAPTER-QQ-002` | Normal | `scenarios/adapter-qq-official/echo-group-at.scenario.yaml` | Group @ text echo, asserting `channel.type: group` and `sender` |
| `SC-ADAPTER-QQ-003` | Boundary | `scenarios/adapter-qq-official/echo-boundary-empty.scenario.yaml` | Empty content echo |
| `SC-ADAPTER-QQ-004` | Boundary | `scenarios/adapter-qq-official/echo-boundary-multiline.scenario.yaml` | Multiline text and ordered replies |
| `SC-ADAPTER-QQ-005` | Permission denial/silence | `scenarios/adapter-qq-official/echo-silent-no-handler.scenario.yaml` | Silence with no handler module (placeholder; no permission model yet, to be replaced with a real denial scenario once the 0.1 permission model lands, R-003) |
| `SC-ADAPTER-QQ-006` | Failure degradation | `scenarios/adapter-qq-official/echo-degrade-send-error.scenario.yaml` | `given.sendError: once` swallows the first send failure; the second reply succeeds |
| `SC-ADAPTER-QQ-007` | Module interaction | `scenarios/adapter-qq-official/echo-interaction-routing.scenario.yaml` | Session routing across alternating C2C and group @ events |

`SC-ADAPTER-QQ-005` is a placeholder for the permission-denial category: no permission model exists yet, so it only verifies silence when no handler module is loaded. R-004 face parsing/outbound normalization is implemented at the adapter boundary with unit tests; scenario registration and real-device face echo smoke tests are handled by subsequent batches.

## Tests

```sh
pnpm build
pnpm test
```

Run only this package's tests:

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
