---
id: PKG-STICKER-GALLERY-EN
title: "@roost/sticker-gallery optional sticker gallery module (stickers.gallery@1)"
lang: en
type: readme
status: active
updated: 2027-01-01
tags: [sticker-gallery, stickers, filestore, attachments, optional-module]
summary: Optional sticker gallery module: listens to inbound messages, lazily resolves image attachments through attachments.resolve@1, collects them into files.store@1 (kind sticker) with thresholds, dedupe, rate limits and quotas, and provides stickers.gallery@1.
related: [PKG-STICKER-GALLERY, PKG-FILESTORE-EN, PKG-RUNTIME-EN]
---

# @roost/sticker-gallery

## Purpose

`@roost/sticker-gallery` is an optional sticker gallery module (`kind: "feature"`, `platforms: ["node"]`, `provides: ["stickers.gallery@1"]`, `requires: ["files.store@1"]`). It is off by default: the runtime mounts it only when `ROOST_STICKER_GALLERY=auto`; when the module is mounted directly its `mode` defaults to `auto`.

- **Automatic collection**: listens to the kernel `message.received` event, handles only attachments whose `kind` is `image`/`other` or whose `contentType` starts with `image/`, and resolves them lazily through `attachments.resolve@1` (no network access of its own, no repeated downloads).
- **Zero external dependencies, L1 compliant**: sources import no `node:*` modules and never use Node `Buffer`; the index is accessed through `host@1` SQL and image bytes go through `files.store@1`.
- **No model picking or outbound**: sending and semantic classification belong to later modules; entries reserve `tags?`, `category?`, `annotations?`, and the service interface reserves `pick?` plus category filter fields.

## Configuration

| Option | Default | Notes |
|---|---|---|
| `mode` | `auto` | `auto` enables collection and `stickers.gallery@1`; `off` opens no database, registers no listener and provides no service (the runtime does not mount the module by default) |
| `dbFile` | `sticker-gallery/gallery.sqlite` | SQLite index file relative to `dataDir` (confined by `host.sql`) |
| `thresholds.allowedFormats` | `["png","jpeg","gif","webp"]` | Format allowlist aligned with the 044 resolver and 046 `files.store@1` (BMP is outside the 044 resolver chain) |
| `thresholds.minBytes` / `maxBytes` | `5120` / `1048576` | Inclusive size range 5 KB–1 MB |
| `thresholds.maxEdge` | `1024` | Inclusive longest-side limit |
| `thresholds.minRatio` / `maxRatio` | `0.75` / `1.8` | Inclusive `width / height` range (0.75 lower bound from the aurabot consensus, 1.8 upper bound from the dsh-roost consensus) |
| `limits.maxPerHour` | `30` | Global hourly successful collection cap (sliding window) |
| `limits.maxEntries` | `500` | Maximum number of gallery entries |
| `limits.maxTotalBytes` | `52428800` | Maximum total gallery bytes (50 MB) |
| `sources.groups` / `private` | `true` / `true` | Group and private source switches; `channel` messages are not collected |
| `sources.collectWho` / `owners` | `"all"` / `[]` | With `"owner"`, only `platform:id` or raw-id `owners` entries match |
| `privacy.hashSenderId` | `true` | `senderId` is stored as `h_<16 hex>` by default; raw user ids are not stored |
| `privacy.includeMessageId` / `includeFilename` | `true` / `true` | Whether to record the message id and the sanitized display filename (full paths are never stored) |
| `resolveTimeoutMs` | `15000` | Per-attachment resolve timeout; timeout aborts and silently skips |
| `logger` | no-op | Receives redacted log lines (no base64, URLs, image bytes or message bodies) |

Runtime environment variables (see [@roost/runtime](../runtime/README.en.md)): `ROOST_STICKER_GALLERY` (`off|auto`, default `off`), `ROOST_STICKER_GALLERY_MAX_PER_HOUR` (positive integer, default 30), `ROOST_STICKER_GALLERY_MAX_ENTRIES` (positive integer, default 500). Other thresholds are module config options only, not environment variables, to keep the switch surface small.

## Collection pipeline

1. Validate the message shape and source policy; each `(platform, botId, messageId, attachmentIndex)` is processed once (in-flight set plus a bounded seen set).
2. Before resolving, check resolver/store availability, the hourly cap and the entry cap; over-limit candidates are skipped without triggering a download.
3. Resolve through `attachments.resolve@1` with a timeout and the module-level `AbortSignal`; failures, timeouts, `unsupported` results or non-image results are silently skipped.
4. Strictly parse `data:image/...;base64,...`, pre-checking the size cap before decoding; sniff magic bytes first, then parse bounded PNG/JPEG/GIF/WebP header dimensions (malformed or truncated headers fail).
5. Validate format allowlist, MIME consistency, size, longest edge and aspect ratio in order; every rejection is logged as a fixed reason code.
6. Serialized commit: `sha256` dedupe → re-check rate limit and entry/byte quotas → `files.store.put({ kind: "sticker", meta })` → `retain({ ref, refKind: "sticker-gallery", refId: entryId })` → insert the local index row. Any failure rolls back usage and writes no index row.
7. On module unload the listener is removed, in-flight resolutions are aborted, pending tasks are awaited (bounded), then the service and database close; no `setInterval` is created and every timeout timer is cleared in `finally`.

The `sticker_gallery_entries` table stores `id` (`stg_<32 hex>`), `ref`, unique `sha256`, `filename`, `content_type`, `size`, `width`, `height`, `platform`, `bot_id`, `scope_id`, `sender_id`, `message_id`, `collected_at`, plus reserved `tags_json`/`category`/`annotations_json` columns. The `files.store@1` meta carries only necessary metadata (`_v`, `source`, `entryId`, `format`, dimensions and source scope) — no base64, signed URLs or raw paths.

## Service `stickers.gallery@1`

There is no global singleton; the service is created and destroyed with the module instance, and calls after unload fail with `sticker-gallery: gallery is closed`.

- `list({ limit?, offset?, since?, source?, category?, tag? })`: paginated `{ entries, total, limit, offset }` ordered by `collected_at DESC, id ASC`; `limit` defaults to 50 (range 1–200), `offset` is a non-negative integer; `source` filters by `platform`/`botId`/`scopeId`/`senderId`; `since` means `collectedAt >= since`.
- `get(ref, { withBytes?, maxBytes? })`: returns `{ entry, bytes?, contentType }`; by default reads through `files.store.getBytes` and verifies size and `sha256`, failing with an integrity error on mismatch.
- `remove(ref)`: serially releases the `refKind: "sticker-gallery"` usage row and deletes the index entry; blobs are not deleted directly and remain for `files.store` TTL/quota/`sweep`. Returns `{ removed: false }` when absent.
- `clear({ all?, source?, scopeId? })`: privacy deletion; requires explicit `all: true` or a source filter (top-level `scopeId` accepted), releasing usage and deleting each matching index row.
- `stats()`: returns `{ entries, bytes, maxEntries, maxTotalBytes, maxPerHour, hourlyCount, sessionCollected, sessionSkipped }`.
- `whenIdle()`: awaits in-flight collection tasks (for tests and orderly shutdown).

## Security and boundaries

- Attachment content, filenames and declared MIME types are untrusted: magic-byte sniffing runs before dimension parsing and the declared MIME must match the sniffed format; filenames keep only a sanitized display name (path separators, control and invisible characters removed, bounded to 64 characters).
- No temporary files are written; image bytes stay in memory until handed to `files.store`. Logs and errors contain only fixed reason codes or opaque entry ids, never image bytes, base64, signed URLs or message bodies.
- Source policy and privacy minimisation: `senderId` is hashed by default; message id and filename recording can be disabled; `clear` supports scope/source privacy deletion.
- Failure isolation: the message handler catches every exception, so parse/store failures never affect the message pipeline and never leave unhandled promise rejections.

## Relationship with 044 / 046

- Consumes image results from `attachments.resolve@1` (044) instead of downloading URLs itself; `files.store@1` (046) owns CAS blobs, reference counts, per-kind quotas and quarantine.
- The runtime always mounts `filestore` (`files.store@1` is available in the real runtime) and mounts this module when `ROOST_STICKER_GALLERY=auto`.

## Evolution reservations

- Entry fields `tags`/`category`/`annotations` and the `list` `category`/`tag` filters are reserved for a later vision/semantic classification module.
- The service type keeps an optional `pick(query)` slot for 048 model-driven sticker picking and outbound; this package implements neither model calls nor outbound.
- The index is already indexed by `platform`/`bot_id`/`scope_id` so platform or scope extensions can build on it.
