---
id: PKG-QQ-MEDIA-EN
title: "@roost/qq-media QQ message endpoints and face-inline Markdown outbound"
lang: en
type: readme
status: active
updated: 2027-01-01
tags: [qq-official, media, markdown, outbound]
summary: QQ official OpenAPI client (text/markdown message endpoints) and the face-inline Markdown outbound sender (single msg_type=2, one passive slot, no local assets, no network, no degradation, redacted summaries); zero external deps, fully injectable.
related: [PKG-QQ-MEDIA, PKG-QQ-FACE-EN, PKG-ADAPTER-QQ-OFFICIAL-EN, R-004]
translationOf: PKG-QQ-MEDIA
---

# @roost/qq-media

## Purpose

`@roost/qq-media` holds all QQ official message outbound logic (043: text + face-inline Markdown) so `adapter-qq-official` stays a minimal wiring layer. The package has zero third-party dependencies, no static `node:*` imports and no global singletons; every dependency (`fetchImpl`/`token`) is injectable and tests run fully offline. Shared helpers (outbound payloads, Markdown rendering, direct-link/size mapping, text summaries) live in `@roost/qq-face` and are re-exported here.

Since 043 the package **no longer contains** rich-media upload (`/files`), face image download/cache, local asset I/O or automatic degradation: the single face outbound path is one `msg_type=2` Markdown message inlining QFace direct-link images, which the QQ platform transfers and renders itself.

## Modules

### `QQOpenApi` (`src/openapi.ts`)

- Messages: `sendGroupMessage` (`POST /v2/groups/{group_openid}/messages`) / `sendPrivateMessage` (`POST /v2/users/{openid}/messages`); the payload supports `msg_type:0` text (`content`) and `msg_type:2` Markdown (`markdown.content`, outer `content` never sent — the official API requires it to stay empty when markdown is present), forwarding `msg_id`/`msg_seq`; `getGatewayUrl`.
- Error summaries: truncated to 300 chars, redacting the access token, `QQBot <token>` and long base64 blobs, stripping control chars/lone surrogates; request bodies and tokens are never echoed.
- No upload endpoints: `uploadGroupFile`/`uploadPrivateFile` were removed with 043 (direct links need no upload).

### Outbound sending (`createQQOutboundSender`)

- `createQQOutboundSender({ api, tracker?, faceImagesEnabled?, faceImageSize?, maxTextLen?, log? })`:
  1. Collects message text and the explicit `reply` target; `planFaceOutbound` plans and cleans marks (including legacy `[face:N]`, raw `<faceType=...>`, control characters).
  2. `faceImagesEnabled=false` (`ROOST_QQ_FACE_IMAGES=off`) or no face segments → a single stripped plain-text `msg_type:0`; with faces → the only Markdown path: `buildQQMarkdownPayload` builds one `msg_type:2` (text segments markdown-escaped with fullwidth substitution, faces inlined as `![canonical name #Npx #Npx](QFace direct link)`, default 20px adjustable 8–32; invalid sizes fail closed at construction).
  3. **One passive slot**: group explicit `reply` uses `reserveExplicitReply` (sharing quota and window with automatic replies), group automatic uses `reserveAutoReply`; without a slot the send is proactive without `msg_id` (quota semantics, not degradation); private keeps the explicit `msg_id` passthrough. One message with any number of faces consumes exactly one passive reply and increments `msg_seq` once.
  4. **No degradation**: send failures log a redacted summary (`sanitizeSummary` plus credential-pattern replacement, also for non-`Error` throw values) and rethrow the original error; the slot is released, no retry, no stripped resend, no silent success.
  5. Empty sanitized content is rejected (no empty message); `dispose()` is a no-op (no timers or handles).

## Configuration

Read by `@roost/runtime` and injected into the adapter: `ROOST_QQ_FACE_IMAGES` (`auto` default / `off`) and `ROOST_QQ_FACE_IMAGE_SIZE` (integer 8–32, default 20; `002`/float/out-of-range rejected with code 002). `ROOST_QQ_FACE_IMAGE_DIR` was removed (now rejected as an unknown variable). When `off`, the strip-only text path runs and no request other than QQ API is made.

## Tests

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-media/test/*.test.mjs
```

Covers the §3 matrix: single `msg_type=2` (empty outer `content`, inline direct links, order/default 20px), size override/boundaries/invalid rejection, multiple faces in one message without splitting, plain-text path, injection escaping, zero mark residue, **no local assets/no network** (fetch/fs never invoked by the face path, no face-image/uploader/MediaFs exports, no `/files` methods), send failures without degradation (no retry/no resend/no silent success, slot release, log redaction), single-slot quota occupation and exhaustion → proactive, long-text safe truncation without splitting syntax, unsupported channel rejection, and empty-message rejection.
