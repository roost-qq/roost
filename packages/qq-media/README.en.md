---
id: PKG-QQ-MEDIA-EN
title: "@roost/qq-media QQ rich-media upload, face image cache and ordered outbound"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [qq-official, media, upload, cache, outbound]
summary: QQ official OpenAPI client (messages + rich-media /files upload), on-demand face image download with bounded disk cache, upload cache and in-flight dedup, ordered text+image outbound planning/sending (passive quota/msg_seq, fail-closed degradation, redacted summaries); zero external deps, fully injectable.
related: [PKG-QQ-MEDIA, PKG-QQ-FACE-EN, PKG-ADAPTER-QQ-OFFICIAL-EN, R-004]
translationOf: PKG-QQ-MEDIA
---

# @roost/qq-media

## Purpose

`@roost/qq-media` holds all QQ official rich-media face outbound logic so `adapter-qq-official` stays a minimal wiring layer (src ≤1200 lines). The package has zero third-party dependencies, no static `node:*` imports and no global singletons; every dependency (`fetchImpl`/`fs`/`now`/`timers`/`token`) is injectable and tests run fully offline. Pure outbound planning, image validation, text/hash helpers and the `MediaFs` port live in `@roost/qq-face` and are re-exported here (to stay within the 2000-line module budget).

## Modules

### `QQOpenApi` (`src/openapi.ts`)

- Messages: `sendGroupMessage`/`sendPrivateMessage` (`msg_type:0` text, `msg_type:7` media, forwarding `msg_id`/`msg_seq`/`media:{file_info}`), `getGatewayUrl`.
- Rich-media upload: `uploadGroupFile` (`POST /v2/groups/{group_openid}/files`) and `uploadPrivateFile` (`POST /v2/users/{openid}/files`) with `file_type:1` (image), base64 `file_data`, `file_name`, `srv_send_msg:false`; returns `file_uuid`/`file_info`/`ttl`.
- Error summaries: truncated to 300 chars, redacting the access token, `QQBot <token>` and long base64 blobs, stripping control chars/lone surrogates; request bodies (`file_data`) and tokens are never echoed.

### Face image resolver (`createFaceImageService`)

- Source order: local directory `localDir` (`<faceId>.png` / `<faceId>.jpg`; invalid content fails without falling back to download) → disk cache `cacheDir` (default `<dataDir>/qq-face-images`) → whitelisted https download (`faceImageUrl`, QFace 128×128).
- Security boundaries: `https:` only with host in the allowlist (default `koishi.js.org`/`qzonestyle.gtimg.cn`; custom ports/userinfo rejected); up to 2 redirects, each hop host-checked; timeout (default 10s, AbortController + timer cleanup); ≤512KB per image (content-length pre-check + streaming byte cap); dimensions ≤2048px; PNG/JPEG magic must match content-type; SVG/HTML/other formats rejected.
- Cache: atomic write (temp file + rename via `MediaFs.writeFileAtomic`); disk TTL (default 7 days) and LRU bounds (default 64 files / 8MB, oldest by mtime evicted); failure negative cache (default 5 minutes, bounded 256 entries); concurrent resolves for the same `faceId` deduplicated; `dispose()` aborts in-flight requests and clears timers/state. Failures return `{ok:false, reason}` and never throw uncaught.
- Filesystem port `MediaFs` is injectable; the Node default `createNodeMediaFs()` acquires `node:fs/promises`/`node:path` through `process.getBuiltinModule` (no static `node:*` import, keeping the L1 gate green; other hosts may omit the port or inject their own).

### Upload cache (`QQMediaUploader`)

- `uploadImage({ scene, target, bytes, fileName?, mime?, contentHash? })`: validates image bytes (≤5MB, PNG/JPEG, dimensions ≤2048), uploads base64 to `/files` with at most one request per call (no automatic retries); responses must contain a non-empty `file_info`; invalid `ttl` is a malformed response.
- Cache key is `[scene, target, "image", sha256(bytes)]` (structured JSON, collision-free); hits refresh the LRU; TTL uses server `ttl` minus a 60s safety skew capped at 3 days (`ttl=0` treated as the cap); default capacity 128 entries; concurrent identical uploads deduplicated; `clear()`/`dispose()` clean up.
- All errors are `QQMediaError` (`code`/`status`) with redacted, bounded messages.

### Outbound planning and sending

- `toQQPayload(message, options)`: plain `msg_type:0`; `【表情: 名称】` marks are stripped and `0x14` is never produced; raw `<faceType=...>`/legacy `[face:N]`/control chars cleaned, surrogate-safe truncation; `markdownSafe` channels also strip only.
- `planQQOutboundParts({ segments, maxParts, maxTextLen })`: merges adjacent text from `planFaceOutbound`, enforces the total text budget, drops whitespace-only text, and when over the part cap **keeps all text first and trims face parts from the end**.
- `buildQQPartPayload({ part, fileInfo?, msgId?, msgSeq? })`: text → `{content, msg_type:0}`; image → `{content:" ", msg_type:7, media:{file_info}}` (the official API requires a non-empty `content` placeholder for `msg_type=7`).
- `createQQOutboundSender({ api, tracker?, faceImages?, uploader?, faceImagesEnabled?, markdownSafe?, maxTextLen?, maxParts? })`:
  1. Plans with `planFaceOutbound`; `markdownSafe`/disabled images/missing services use a single stripped text message.
  2. Group passive replies cap the part count by `tracker.availableAutoReplies` (automatic) or `tracker.availableReplies` (explicit `reply`); 0 degrades to a proactive text without `msg_id`.
  3. Resolves/uploads face images first (failures drop the face and log a redacted line), then merges text around dropped faces; fewer final parts than planned means no wasted quota.
  4. Group explicit `reply` reserves per part via `reserveExplicitReply` (sharing the 5-replies/5-minutes quota and window with automatic replies; parts without a slot are sent proactively without `msg_id` and logged); group automatic reserves per part via `reserveAutoReply` (release on failure, commit on success; reservation race releases and degrades to one plain text).
  5. Sends in order: a text failure fails the send and releases remaining slots; an image send failure releases only that slot and continues with later parts; all-failed or zero parts rejects (no empty message).
  6. Returns the first successful part's message id; body text is never lost and there are no retry storms.

## Configuration

Read by `@roost/runtime` and injected into the adapter: `ROOST_QQ_FACE_IMAGES` (`auto` default / `off`) and `ROOST_QQ_FACE_IMAGE_DIR` (local directory, highest priority). When `off`, `createQQOutboundSender` takes the strip-only path and `createFaceImageService.resolve` returns `disabled` without any QFace download request.

## Tests

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-media/test/*.test.mjs
```

Covers download allowlist/redirects/timeout/size/magic/content-type/dimensions, local override and path/format validation, cache hit/expiry/capacity/concurrency/negative cache, upload cache TTL/LRU/concurrency/malformed responses/redaction, planner ordering and caps, sender multi-part ordering/quota/degradation/empty messages/explicit replies, and `createNodeMediaFs` atomic read/write in a real temp directory.
