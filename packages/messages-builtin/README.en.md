---
id: PKG-MESSAGES-BUILTIN-EN
title: "@roost/messages-builtin message archive module (messages@1)"
lang: en
type: readme
status: active
updated: 2027-01-01
tags: [messages, archive, sqlite, fts5, privacy]
summary: Built-in messages@1 full chat archive over Host SQLite with inbound/outbound auto-archiving, FTS5 search (LIKE fallback), FileRef media references, dedupe, retention quotas and privacy deletion.
related: [PKG-MESSAGES-BUILTIN, PKG-SESSION-BUILTIN-EN, PKG-FILESTORE-EN, PKG-RUNTIME-EN]
---

# @roost/messages-builtin

## Purpose

`@roost/messages-builtin` is the built-in implementation of `messages@1` (`kind: feature`, `platforms: ["node", "dsh", "android"]`, `permissions: ["storage"]`). It stores the **full chat archive**, independent of the `session@1` model context window (`session-builtin` keeps the recent N messages/char budget; the archive is unaffected by session trimming or resets).

- **Metadata and media separated**: message text lives in `messages`; attachments store only metadata and an optional `FileRef` (`fil_<32 hex>` from [files.store@1](../filestore/README.en.md)) in `message_attachments`. Binary data, base64, `data:` URIs and signed download URLs are never persisted.
- **Pure L1**: source depends only on `@roost/kernel`, `@roost/sdk` and `@roost/face-markup`, imports no `node:*` or third-party packages, and runs all SQL through `host@1` `host.sql`. It shares `roost.db` with `storage-sqlite`/`session-builtin` using its own migration record.
- **No background timers**: no `setInterval`; writes and cleanup run on the calling path, and `dispose()` waits for the queue with a bound before closing the connection.

## Storage model

Module migration record `roost_schema_migrations(module='messages-builtin', version=1)`:

| Table | Role and key constraints |
|---|---|
| `messages` | `seq INTEGER PRIMARY KEY AUTOINCREMENT` (stable ordering/cursor), `id` (opaque unique id), `external_id`, `platform`, `bot_id`, `scope_id`, `channel_type`, `sender_id`, `sender_role`, `direction` (`in`/`out`, CHECK), `content`, `content_bytes` (UTF-8 byte estimate), `created_at` (event/send time), `archived_at`, `reply_to`, `thread_id`, `meta` (small JSON, max 4096 bytes) |
| `message_attachments` | `message_id` FK (`ON DELETE CASCADE`), `file_ref` (optional FileRef), `kind`, `filename`, `content_type`, `size`, `width`, `height`, `meta`; **no binary or URLs** |
| `messages_fts` | FTS5 virtual table (`unicode61`): `search_text` holds CJK characters separated by spaces; `raw_content`/`sender_id` are UNINDEXED; `rowid = messages.seq` |

Indexes: `messages(scope_id, created_at, seq)`, `messages(created_at, seq)`, `messages(sender_id)`, `messages(direction)`, `messages(platform, bot_id)`, plus the partial unique dedupe index `(platform, bot_id, scope_id, external_id, direction) WHERE external_id IS NOT NULL AND external_id <> ''` (empty `external_id` rows never dedupe).

### FTS and fallback

- On open, `detectFts5()` probes the host SQLite build (`CREATE VIRTUAL TABLE temp... USING fts5(x)`); when available, `messages_fts` is created and existing messages are backfilled (rows written during a degraded period are indexed on the next FTS-enabled open).
- Queries are split into at most 16 word/CJK runs (64 code points per term, 512 code points total). Each term becomes a double-quoted FTS phrase; CJK terms are written with spaces between characters (`你好` → `"你 好"`), joined with `AND`. Quotes, `OR`/`NEAR`/`*`/`-`/`:` and SQL fragments are treated as ordinary terms or separators and can never form FTS syntax; all filters and `MATCH` use bound `?` parameters.
- Without FTS5 (or if table creation fails), search degrades to multi-term `LIKE ... ESCAPE '\'` (with `%`/`_`/`\` escaped); `stats().searchMode` reports `"like"`. Deletes need no FTS sync in degraded mode, and re-enabling backfills the index.
- `snippet` is generated server-side: at most 160 code points, control characters removed, whitespace collapsed, and configured secrets, URLs, `data:` URIs and tokens ≥64 chars masked. `rank` is FTS5 `bm25` (`null` in LIKE mode).

## Automatic archiving

- **Inbound**: subscribes to kernel event `message.received`. Readable text is reconstructed from `segments`: `text`/`markdown` concatenated, `face` rendered through canonical display (`【表情: name】`/`[表情包: name]`/`[表情]`), raw `<faceType=...>` tags and legacy `[face:N]` placeholders stripped, and 044 attachment placeholders preserved. If text is empty but attachments exist, placeholders are synthesized by kind (`[图片]`/`[文件]`/`[语音]`/`[视频]`/`[附件]`). `scopeId` uses the event field when present, otherwise `resolveScopeId` with the default policy over `platform + botId + channel + sender` (matching the `agent-command` session scope). Attachments keep `kind`/`filename`/`contentType`/`size`/`width`/`height` and a validated `fileRef` (`fileRef`/`file_ref`/`ref` matching `fil_<32 hex>`).
- **Outbound**: `agent-command` emits `message.delivered` per chunk after the entire reply is delivered successfully (`{platform, botId, scopeId, channelType, senderId, senderRole, externalId, content, timestamp}`; the name avoids the `message.sent` event already used by the test host/adapter layer); failed turns (including mid-chunk failures) emit nothing and are not archived. The listener only maps and enqueues; failures log redacted lines and never block or reject the message pipeline.
- **Dedupe**: repeated inbound events or retried outbound sends hitting the partial unique index return the existing record with `deduped: true`.
- **Serialization**: all operations share one Promise queue; writes run in `BEGIN IMMEDIATE` transactions and retry `SQLITE_BUSY`/`locked` up to 3 times (10/20 ms backoff).

## Service API (`messages@1`)

Constants and types are exported from this package (keeping the `@roost/sdk` line budget intact): `MESSAGES_SERVICE = "messages@1"`, `MESSAGE_RECEIVED_EVENT = "message.received"`, `MESSAGE_DELIVERED_EVENT = "message.delivered"`, `messagesBuiltinModule`, `createMessagesService`, and more. The service has no global singleton and closes with the module.

| Method | Description |
|---|---|
| `append(entry)` | Append one archive entry, returning `{ entry, deduped }`; auto-archiving uses the same path. Validates required fields, direction, attachments (≤32), `meta` size and FileRef shape |
| `list({scopeId?, allScopes?, platform?, botId?, senderId?, direction?, from?, to?, limit?, before?})` | Stable `seq DESC` order; `limit` defaults to 50 and is clamped to 200; `before` is the last `seq` of the previous page. Omitting `scopeId` requires explicit `allScopes: true` |
| `search({query, scopeId?, allScopes?, ...filters, limit?, offset?})` | FTS5 (or LIKE fallback) search returning `{ message, snippet, rank }`; empty/punctuation-only queries return `[]` and never throw syntax errors |
| `stats({scopeId?})` | Returns `{ scopeId, count, bytes, scopes, firstAt, lastAt, searchMode }`; `bytes` estimates UTF-8 content bytes (attachments excluded) |
| `deleteScope(scopeId)` | Deletes the scope's messages, attachment metadata and FTS rows in one transaction; returns counts |
| `deleteMessage(id)` | Deletes one message by id (with attachments and FTS row); returns whether it existed |
| `sweep({dryRun?})` | Applies retention: age expiry first, then oldest rows over `maxEntries`, then oldest rows over `maxBytes`; `dryRun: true` reports counts/freed bytes without changing data |
| `dispose()` | Stops accepting calls, waits for the queue with a bound (`flushTimeoutMs`, default 1000 ms), then closes the database; idempotent; later calls fail with `messages-builtin: service is closed` |

All query results (arrays, entries, attachments, nested `meta`, stats and sweep results) are frozen before return. Errors always start with `messages-builtin:` and never include message content, base64 or signed URLs.

## Configuration

Module config (`MessagesBuiltinConfig`):

| Field | Default | Description |
|---|---|---|
| `file` | `"roost.db"` | Safe path relative to host `dataDir`; rejects absolute paths, `..`/empty segments, drive letters or control characters |
| `busyTimeoutMs` | host default (5000) | `PRAGMA busy_timeout`, integer 0–60000 |
| `retentionDays` | `90` | Retention days (0–36500); `0` disables age expiry |
| `maxEntries` | `100000` | Max rows (0–10000000); `0` disables the entry quota |
| `maxBytes` | `67108864` (64 MiB) | Max estimated UTF-8 content bytes; `0` disables the byte quota |
| `flushTimeoutMs` | `1000` | Upper bound for waiting on in-flight writes in `dispose()` (1–60000 ms) |
| `logger` / `secrets` | unset / `[]` | Redacted single-line logger and secret values to mask; only whitelisted metadata keys are logged, never content/base64/URLs |

Runtime environment variables (see [@roost/runtime](../runtime/README.en.md)):

| Variable | Default | Description |
|---|---|---|
| `ROOST_MESSAGES_ARCHIVE` | `auto` | `auto` mounts this module; `off` skips mounting, table creation and listeners |
| `ROOST_MESSAGES_RETENTION_DAYS` | `90` | Passed as `retentionDays`; `0` disables expiry |
| `ROOST_MESSAGES_MAX_ENTRIES` | `100000` | Passed as `maxEntries`; `0` disables the cap |

Default rationale: archiving is a core searchable capability so it defaults to `auto`, while privacy-sensitive deployments can switch to `off`; 90 days covers common recall needs without unbounded growth; 100000 rows stays manageable in one local SQLite file; the 64 MiB text quota keeps the archive from bloating the database because media stays in the file store. Invalid values are rejected with `ROOST-E-RUNTIME-002` at the runtime layer and `messages-builtin:` errors at the module layer, without echoing raw values.

## Privacy and failure conditions

- Logs and errors contain only event names, reason codes, counts and redacted error summaries (secrets, URLs, `data:` URIs and long tokens masked). Message content, attachment bytes and signed URLs are never logged; the mapper drops `attachments[].url`, raw `meta` objects and `providerData`/`ext`.
- A corrupt database (`not a database`/`corrupt`/`malformed`) or a newer schema version (module record or global `user_version` above supported) is refused while preserving the original file; a missing `host@1` keeps the module pending (direct `apply` throws); duplicate `messages@1` registration is refused.
- When the underlying connection is closed or read-only, service methods fail with readable `messages-builtin: <operation> failed: ...` errors; event listeners catch and log them without affecting the main message pipeline.

## Evolution notes

`messages` reserves `meta`, `reply_to` and `thread_id`; service filters and cursors can be extended to time ranges/platforms/vector search/export; media flows through FileRef so encryption, compression and cloud sync remain owned by `files.store@1`; mapping to ADR-0007 `InputEnvelope` is left to a future integration layer. The `messages@1` contract stays in this package for now and can later move to `@roost/sdk` without changing the data shape.

## Example

```ts
import { createContext } from "@roost/kernel";
import { hostNodeModule } from "@roost/host-node";
import { MESSAGES_SERVICE, messagesBuiltinModule } from "@roost/messages-builtin";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(messagesBuiltinModule, { file: "roost.db", retentionDays: 90, maxEntries: 100_000 });
const messages = ctx.get(MESSAGES_SERVICE);
await messages.append({
  platform: "local",
  botId: "local-bot",
  scopeId: "scope-demo",
  channelType: "private",
  senderId: "user-1",
  direction: "in",
  content: "hello archive",
});
const hits = await messages.search({ scopeId: "scope-demo", query: "hello" });
await ctx.dispose();
```
