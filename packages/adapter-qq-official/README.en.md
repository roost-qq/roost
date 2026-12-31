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

`fetchImpl`, `socketFactory`, and `now` (clock source, defaults to `Date.now`) are injection points for tests and are not required in production.

## Suggested environment variables

A later CLI task reads these variables and injects them into the module configuration:

- `ROOST_QQ_APP_ID` — maps to `appId`
- `ROOST_QQ_CLIENT_SECRET` — maps to `clientSecret`

## Events and capabilities

- Supported inbound events: `GROUP_AT_MESSAGE_CREATE` (group @) and `C2C_MESSAGE_CREATE` (C2C), normalized and delivered to the kernel via `message.received`; all other events are ignored.
- Inbound `content` parses `<faceType=...>` face markup at the adapter boundary into structured `{type:"face", faceType, faceId?, ext?}` segments while keeping text in order as `text` segments; plain-text messages keep the existing `[{type:"text", text}]` shape.
- Outbound: group or C2C message endpoints are selected by `channel.type`; a `reply` segment maps to `msg_id`, and group payloads carrying `msg_id` also carry `msg_seq`.
- Capability service `adapter.qq-official.capabilities@1`: `markdown: false`, `buttons: false`, `recall: false`, `edit: false`, `mediaUpload: false`, `maxTextLen: 2000`, `rateLimit: 5`.
- Service names: `adapter.qq-official@1` (bot instance) and `adapter.qq-official.capabilities@1` (capability declaration).

## Group passive replies

In official QQ groups, a message carrying an inbound `msg_id` is a passive reply and does not require the "allow the bot to speak proactively in group chats" switch. Each connection closure tracks state per `(group, inbound msg_id)` (C2C messages are not tracked) and fills outbound group messages under the following rules:

- Inbound `msg_id` dedup: redelivery of the same `msg_id` never resets counters or the time window; a new distinct `msg_id` establishes independent state and becomes the group's latest automatic target. Both the dedup set and state tables are bounded.
- The passive reply window is 5 minutes (300000 ms, inclusive) after the inbound message, with at most 5 automatic replies per inbound message; expired windows or exhausted quotas degrade to ordinary group messages without `msg_id`/`msg_seq`.
- Before sending, a passive slot is **reserved synchronously and atomically**: concurrent sends in the same tick get at most 5 passive slots, and excess sends degrade to proactive messages without `msg_id`; failed sends release the slot (no quota consumed) while successful sends commit it.
- `msg_seq` starts at 1 and increments per send attempt for each `(group, msg_id)`, including failed attempts; `QQMessagePayload`/`QQOutboundPayload` and `openapi.ts` forward the field.
- An explicit `reply` segment takes precedence and does not consume the automatic quota; it also carries that `msg_id`'s incrementing `msg_seq`, and an untracked explicit target starts at `msg_seq=1` with bounded state.
- C2C sends are unchanged (no `msg_id`/`msg_seq`); adapter `close()` clears tracker state. The tracker's public methods `recordInbound({ groupId, msgId })`, `reserveAutoReply({ groupId })`, `reserveExplicitReply({ groupId, msgId })` and `clear()` all use structured object parameters.

## Face markup normalization (R-004)

- Inbound parsing: `<faceType=4,faceId="",ext="...">` becomes `{type:"face", faceType: 4, faceId: "", ext: "..."}`; numeric `faceType` becomes `number`, otherwise it stays a string; single/double quotes, commas inside quotes, escaped quotes and arbitrary attribute order are supported. Unclosed or malformed markup (missing `>`, attribute without `=`, unclosed quote, `<` inside the tag, etc.) is preserved verbatim as text without crashing or losing characters.
- Outbound rendering: `face` segments render as the canonical placeholder `[face:<faceType>]` (`[face]` when missing); after concatenating text segments, any residual valid raw `<faceType=...>` markers are converted/stripped and malformed `<faceType=` prefixes become `[face]`, guaranteeing outbound `content` never contains raw face markup.
- Text truncation (`maxTextLen` in `toQQPayload` and OpenAPI error summaries) cuts on code-point/surrogate-pair boundaries and replaces lone surrogates with U+FFFD, never leaving lone surrogate code units.

## Limitations

The first stage supports text messages only, covering C2C and group @ conversations. Media upload (images, voice, video, files), full guild events, buttons and keyboards, and message recall APIs are not supported (`recall` is declared `false` until a recall API lands). If no heartbeat ACK or any legal downstream payload arrives within `heartbeatTimeoutMs` after sending a heartbeat, the gateway closes the old socket and reconnects with exponential backoff. Module unload, including unload before connect completes, closes any late connection, registers no service and leaves no timers behind. Live integration requires valid QQ Open Platform credentials; unit tests use mocks exclusively and never touch the network.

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

`SC-ADAPTER-QQ-005` is a placeholder for the permission-denial category: no permission model exists yet, so it only verifies silence when no handler module is loaded. R-004 face parsing/outbound normalization is implemented at the adapter boundary with unit tests; scenario registration and real-device face echo smoke tests are handled later by the main session/023.

## Tests

```sh
pnpm build
pnpm test
```

Run only this package's tests:

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
