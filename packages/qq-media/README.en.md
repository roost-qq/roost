---
id: PKG-QQ-MEDIA-EN
title: "@roost/qq-media QQ message endpoints, face-inline Markdown outbound and inbound attachment chain"
lang: en
type: readme
status: active
updated: 2027-01-01
tags: [qq-official, media, markdown, outbound, attachments]
summary: QQ official OpenAPI client (text/markdown message endpoints), the face-inline Markdown outbound sender (single msg_type=2, one passive slot, no local assets, no network, no degradation, redacted summaries) and the inbound attachment chain (attachments parsing, URL security validation, bounded in-memory download and the attachments.resolve@1 resolver); zero external deps, fully injectable.
related: [PKG-QQ-MEDIA, PKG-QQ-FACE-EN, PKG-ADAPTER-QQ-OFFICIAL-EN, R-004, R-006, R-009]
translationOf: PKG-QQ-MEDIA
---

# @roost/qq-media

## Purpose

`@roost/qq-media` holds all QQ official message outbound logic (043: text + face-inline Markdown) and the inbound attachment chain (044: attachment parsing, secure download and resolver) so `adapter-qq-official` stays a minimal wiring layer within its manifest source budget (≤1200 lines). The package has zero third-party dependencies, no static `node:*` imports and no global singletons; every dependency (`fetchImpl`/`token`/`filesStore`) is injectable and tests run fully offline. Shared helpers (outbound payloads, Markdown rendering, direct-link/size mapping, text summaries) live in `@roost/qq-face` and are re-exported here.

Since 043 the package **no longer contains** outbound rich-media upload (`/files`), face image download/cache, local asset I/O or automatic degradation: the single face outbound path is one `msg_type=2` Markdown message inlining QFace direct-link images, which the QQ platform transfers and renders itself. The 044 inbound attachment download serves model input only (bounded in-memory, never written to disk, no gallery) and never uploads.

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

### Inbound attachment parsing (`src/attachments.ts`, 044)

- `parseAttachments({ list, extraHosts? })`: normalizes official event `attachments[]` into `MessageAttachment { kind, contentType, filename, size, width?, height?, url? }`; at most `ATTACHMENT_MAX_COUNT=8` per message, malformed entries skipped without throwing; filenames go through `sanitizeAttachmentFilename` (C0/C1/zero-width/bidi controls and path separators stripped, 64 code points max); dimensions are bounded positive integers.
- `validateAttachmentUrl({ url, allowlist })` (fail-closed, R-006): only `https://`, no userinfo, no port, host on the merged allowlist (default `multimedia.nt.qq.com.cn`, exact or subdomain match); any other shape yields `undefined` and the raw URL is never kept.
- `attachmentPlaceholder(attachment)`: bounded readable placeholder (`[图片: name]`/`[文件: name]`/`[语音]`/`[视频]`/`[附件: name]`) used by message text segments and history/logs.

### Secure download and resolver (`src/attachment-resolver.ts`, 044)

- `resolveAttachmentOptions` / `inboundAttachmentAllowlist`: fail-closed config validation (`mode: "auto"|"off"`, merged host allowlist, timeout/size defaults).
- `downloadAttachment`: bounded in-memory download — `AbortController` timeout (default 10000ms), `Content-Length` pre-check plus incremental over-limit `cancel` (images 5MB, files 1MB by default), `redirect:"manual"` redirects re-validated hop-by-hop against the allowlist (at most 2 hops); never written to disk; failures return URL-free fixed reason strings and never throw uncaught errors.
- `sniffImageMime` (PNG/JPEG/GIF/WebP magic bytes), `looksLikeMarkup` (HTML/SVG/script impostors rejected), `bytesToBase64` (Buffer-free chunked encoding), `sanitizeFileText`/`truncateFileText` (control/invisible/lone-surrogate sanitization and code-point truncation).
- `createAttachmentResolver({ options, fetchImpl?, filesStore?, log? })`: implements `attachments.resolve@1` (`AttachmentResolveService`) — images yield data-URL content, text-like files get bounded extraction, voice/video/other yield readable `unsupported` reasons; successful downloads are stored via `files.store@1` as `kind:"inbound-attachment"` with a `retain` message reference (`refKind:"message"`/`refId:messageId`), failures log and degrade only; `dispose()` idempotently stops further resolution.

## Configuration

Read by `@roost/runtime` and injected into the adapter: `ROOST_QQ_FACE_IMAGES` (`auto` default / `off`) and `ROOST_QQ_FACE_IMAGE_SIZE` (integer 8–32, default 20; `002`/float/out-of-range rejected with code 002). `ROOST_QQ_FACE_IMAGE_DIR` was removed (now rejected as an unknown variable). When `off`, the strip-only text path runs and no request other than QQ API is made.

## Tests

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-media/test/*.test.mjs
```

Covers the §3 matrix: single `msg_type=2` (empty outer `content`, inline direct links, order/default 20px), size override/boundaries/invalid rejection, multiple faces in one message without splitting, plain-text path, injection escaping, zero mark residue, **no local assets/no network** (fetch/fs never invoked by the face path, no face-image/uploader/MediaFs exports, no `/files` methods), send failures without degradation (no retry/no resend/no silent success, slot release, log redaction), single-slot quota occupation and exhaustion → proactive, long-text safe truncation without splitting syntax, unsupported channel rejection, and empty-message rejection.
