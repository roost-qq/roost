---
id: PKG-ADAPTER-QQ-OFFICIAL-EN
title: "@roost/adapter-qq-official Official QQ Bot Adapter"
lang: en
type: readme
status: active
updated: 2026-12-30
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

`fetchImpl` and `socketFactory` are injection points for tests and are not required in production.

## Suggested environment variables

A later CLI task reads these variables and injects them into the module configuration:

- `ROOST_QQ_APP_ID` — maps to `appId`
- `ROOST_QQ_CLIENT_SECRET` — maps to `clientSecret`

## Events and capabilities

- Supported inbound events: `GROUP_AT_MESSAGE_CREATE` (group @) and `C2C_MESSAGE_CREATE` (C2C), normalized and delivered to the kernel via `message.received`; all other events are ignored.
- Outbound: group or C2C message endpoints are selected by `channel.type`; a `reply` segment maps to `msg_id`.
- Capability service `adapter.qq-official.capabilities@1`: `markdown: false`, `buttons: false`, `recall: true`, `edit: false`, `mediaUpload: false`, `maxTextLen: 2000`, `rateLimit: 5`.
- Service names: `adapter.qq-official@1` (bot instance) and `adapter.qq-official.capabilities@1` (capability declaration).

## Limitations

The first stage supports text messages only, covering C2C and group @ conversations. Media upload (images, voice, video, files), full guild events, buttons and keyboards, and message recall APIs are not supported. Live integration requires valid QQ Open Platform credentials; unit tests use mocks exclusively and never touch the network.

## Tests

```sh
pnpm build
pnpm test
```

Run only this package's tests:

```sh
node --test packages/adapter-qq-official/test/*.test.mjs
```
