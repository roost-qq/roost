---
id: ADR-0002-EN
title: ADR-0002 Official QQ bot adapter (adapter-qq-official)
lang: en
type: adr
status: active
updated: 2026-12-30
tags: [adr, adapter, qq-official]
summary: adapter-qq-official is an adapter-kind module implementing only the QQ Official Bot initially; layering and account model follow the aurabot V2 adapter approach on the Roost adapter@1 contract.
related: [ADR-0002]
translationOf: ADR-0002
---

# ADR-0002 Official QQ bot adapter (adapter-qq-official)

## Context

The first platform target is the QQ Official Bot (QQ Open Platform). The adapter must plug in as a kernel module, normalize inbound events and outbound messages for conversation, persona and memory modules, and keep platform differences out of upper layers.

## Reference (aurabot V2 adapters)

- `AdapterSpec` describes a platform: `platform`, `name`, `events`, `connect(rawConfig, runtime)`; one connection instance per bot account.
- Layering: `AccessTokenProvider` (token fetch/refresh), `QQOpenApi` (REST wrapper), `QQGateway` (WebSocket gateway, auth, heartbeat, reconnect, intents), `QQOfficialBot` (send/receive, media rendering), `plugin` (registration and account config).
- Inbound events are normalized into the unified message model; outbound messages are converted according to platform capabilities.

## Decision

1. `adapter-qq-official` is a `kind: adapter` module declaring `provides: ["adapter@1", "platform:qq-official"]` and implementing the `@roost/sdk` `AdapterSpec` / `AdapterBot` contract.
2. Layout: `access-token`, `gateway`, `openapi`, `inbound` (events → `Message`), `outbound` (`Message` → platform payload with Markdown fallback, keyboard, splitting), `plugin` (kernel mount, account config and lifecycle).
3. Capability declaration: `markdown`, `buttons`, `recall`, `edit`, `mediaUpload`, `maxTextLen`, `rateLimit`; feature modules degrade accordingly.
4. Credentials (`appId`, `clientSecret`) come from the kernel secret store and never appear in logs or exported reports.
5. **Only the QQ Official Bot is implemented initially**; OneBot, Telegram, Satori and others become separate modules on the same `adapter@1` contract, with no multi-platform branches inside this module.
6. The layering and naming follow aurabot V2 (MIT); the implementation is rewritten under MPL-2.0 with attribution kept in the release-stage `CREDITS.json` artifact (the repository currently embeds no third-party code; `CREDITS.json` is generated with the first release that includes third-party components).

## Consequences

- Phase 0 validation ① is measured by QQ private and group @ echo.
- Adding a platform means adding an adapter module; kernel and feature modules stay unchanged.
