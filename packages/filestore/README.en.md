---
id: PKG-FILESTORE-EN
title: "@roost/filestore file storage foundation (files.store@1)"
lang: en
type: readme
status: active
updated: 2027-01-02
tags: [filestore, storage, cas, files-store, security]
summary: Default files.store@1 implementation over content-addressed blobs and a SQLite three-table index, with usage-pinned retention, per-kind TTL/quota, quarantine anti-replay, scoped permissions and streaming I/O.
related: [PKG-FILESTORE]
---

# @roost/filestore

## Purpose

`@roost/filestore` is the default implementation of `files.store@1` (`kind: "storage"`, `platforms: ["node"]`). The contract is frozen in [ADR-0006](../../docs/adr/0006-filestore.en.md), security boundaries are specified by [R-010](../../rules/R-010-file-storage.en.md) and [boundaries](../../docs/conventions/boundaries.en.md), and public types live in [packages/sdk/src/files.ts](../sdk/src/files.ts).

- **Logical vs content identity**: blobs are addressed by the SHA-256 of the uncompressed logical payload; every `put` creates an independent opaque `FileRef` (`fil_<32 hex>`). Repeated writes of identical bytes share one physical blob and one `file` row, while each gets its own `asset` row, `kind`, metadata and `usage` lifecycle.
- **Pure L1 module**: package sources import neither `node:*` modules nor third-party packages and never use Node `Buffer`. SQL goes through `host.sql` and binary bytes go through the injected `FileStoreBackend`.
- **Offline and URL-free**: `put` accepts only `bytes` or `stream` (exactly one). URL allowlists, HTTPS, SSRF/redirect protection and download timeouts belong to adapters or a secure download layer. The store never mints public permanent URLs.
- **Zero background timers**: the store never creates `setInterval`; `sweep` runs only when explicitly invoked (with side-effect-free `dryRun`).

## Wiring

The kernel module `filesStoreModule` (`name: "filestore"`) declares `inject: ["host@1"]` and provides `files.store@1`:

- When `host@1` exposes `createFileBackend` (for example after wrapping it with `attachNodeFileBackend(host)`), the module creates the default `file` backend automatically.
- When the host comes from `hostNodeModule` (which provides a bare host without `createFileBackend`), pass `backend: createNodeFileBackend({ dataDir })` explicitly in module config; otherwise activation fails with `002` before opening any database.
- Direct assembly can also call `createFileStore({ host, ... })`, which synchronously returns a `FileStore` instance.

```ts
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule, createNodeFileBackend } from "@roost/host-node";
import { filesStoreModule } from "@roost/filestore";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(filesStoreModule, {
  backend: createNodeFileBackend({ dataDir: "./data" }),
});

const files = ctx.get(CONTRACTS.filesStore);
const { ref } = await files.put({ kind: "image", bytes: pngBytes });
await files.retain({ ref, refKind: "message", refId: "m-1001" });
const { stream } = await files.get(ref);
await files.release({ ref, refKind: "message", refId: "m-1001" });
await ctx.dispose();
```

## Layout and blob format

Relative to instance `dataDir`:

- SQLite metadata: `<dataDir>/filestore/files.sqlite` (WAL, `foreign_keys = ON`, `busy_timeout` default 5000 ms, configurable `0..60000`).
- Content blobs: `<dataDir>/filestore/blobs/<sha[0:2]>/<sha[2:4]>/<full 64-char lowercase sha256>`.
- Staging files: `<dataDir>/filestore/blobs/.tmp/<uuid>.tmp` on the same filesystem; fsync after writing, then atomic exclusive placement via `fs.link` (fallback `COPYFILE_EXCL` where hard links are unsupported). Existing blobs are never overwritten.
- Fixed 10-byte blob header: `magic "ROFS"(4B) + version(u8=1) + codec(u8, 0=raw, 1 reserved zstd) + flags(u32 BE=0)` followed by the payload. `sha256` and `size` always describe the payload (excluding the 10-byte header). Any mismatch of magic/version/codec/flags fails with `004` on read and triggers quarantine.

SQLite tables follow `<module>_<name>` naming:

| Table | Role and key constraints |
|---|---|
| `filestore_file` | `sha256` PK, `size`, `created_at`, `last_access_at`; deleted only when no `asset` references it |
| `filestore_asset` | `id` (`FileRef`) PK, `kind`, `filename`, `content_type`, `sha256` FK (`ON DELETE RESTRICT`), `owner`, `scope_id`, `created_by` (origin JSON), `meta` (JSON text), `quarantined`, `quarantine_reason`, `created_at` |
| `filestore_usage` | Composite PK `(owner, ref_kind, ref_id, asset_id)`, `asset_id` FK (`ON DELETE RESTRICT`); row presence is the pin (idempotent, never negative) |
| `filestore_blocklist` | `sha256` PK + `reason` + `created_at`; independent of `file`/`asset` lifecycle, never removed by GC |

Migrations are recorded in `roost_schema_migrations` for `module = 'filestore'` (`version = 1`) and mirrored in `PRAGMA user_version`. Newer versions close the connection and refuse to open without altering the original database. All SQL parameters use `?` bindings and composite keys are native multi-column keys, never separator-concatenated strings.

## Configuration (`FilesStoreConfig`)

| Field | Default | Description |
|---|---|---|
| `dbFile` | `"filestore/files.sqlite"` | Safe relative path under `dataDir`; rejects absolute paths, `.`/`..`/empty segments, backslash escapes and `:` (drive/ADS prevention) |
| `busyTimeoutMs` | `5000` | Integer `0..60000` |
| `owner` | `"runtime"` | Root handle principal, `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` |
| `scopeId` | unset | Bound scope (e.g. a `resolveScopeId` `scp2_...` id, whose encoding must be valid); also any 1–200 char control-free identifier |
| `allowedKinds` / `allowedRefKinds` | unset | Allowlist arrays applied to scoped views |
| `allowQuarantine` / `allowSweep` | root `true`, scoped `false` | Scoped views default to denied; a derived handle may request `true` only when the parent already allows it, otherwise `007` (never widens) |
| `defaultKindPolicy` | `{}` | Overrides applied to every kind on top of built-in defaults |
| `kinds` | `{}` | Per-kind overrides keyed by `/^[a-z][a-z0-9-]{0,63}$/`; precedence: built-in < `defaultKindPolicy` < `kinds[kind]` |
| `unknownKindPolicy` | `"temp"` | Unknown well-formed kinds use the `temp` fallback (plus `kinds[kind]` if present), or `"reject"` to refuse new `put` (existing `get`/`sweep` still work) |
| `allowActiveContent` | `false` | Even when `true`, only HTML/SVG matching the sniffed markup (or undeclared but sniffed as such) is allowed; never disguised as an image MIME |
| `maxMetaBytes` | `32768` | Max serialized UTF-8 bytes of `meta` |
| `orphanMinAgeMs` | `60000` | Grace period before unreferenced backend blobs and stale `.tmp` files are physically unlinked (prevents racing concurrent writers; `0` deletes immediately) |
| `backend` / `backendKind` | resolved `file` | `backend` accepts a custom `FileStoreBackend` instance; `backendKind` accepts only `"file"` (`"s3"` etc. without an instance fails with `002`) |

Unknown top-level config keys or unknown policy keys are rejected with `002`.

### Built-in kind defaults (`KNOWN_KINDS`)

`0` for `ttlMs` / `maxBytes` / `maxEntries` disables that limit; `maxFileBytes` must be a positive integer. TTL runs from `asset.created_at` and reads do not extend it.

| kind | `ttlMs` | `maxBytes` | `maxFileBytes` | `maxEntries` |
|---|---:|---:|---:|---:|
| `inbound-attachment` | 604800000 (7d) | 536870912 (512 MiB) | 20971520 (20 MiB) | 10000 |
| `image` | 2592000000 (30d) | 536870912 | 20971520 | 10000 |
| `sticker` | 0 (no age expiry) | 268435456 (256 MiB) | 5242880 (5 MiB) | 10000 |
| `audio` | 2592000000 (30d) | 536870912 | 52428800 (50 MiB) | 5000 |
| `document` | 7776000000 (90d) | 1073741824 (1 GiB) | 52428800 (50 MiB) | 5000 |
| `generated` | 2592000000 (30d) | 536870912 | 52428800 (50 MiB) | 5000 |
| `temp` | 86400000 (24h) | 134217728 (128 MiB) | 10485760 (10 MiB) | 2000 |

`inbound-attachment` is the dedicated kind for inbound attachments (044): the adapter's secure download layer `put`s QQ inbound attachments under this kind and pins them with a message reference (`retain` with `refKind:"message"`, `refId:msgId`); unreferenced assets expire via the 7-day TTL. URL validation, downloading, magic-byte and size limits belong to the adapter/secure-download layer — this base never touches the network or accepts URLs.

## Service methods and retention semantics

All cross-module `FilesStoreService` methods return Promises:

- `put({ kind, bytes | stream, filename?, contentType?, meta?, scopeId?, expectedSha256?, signal?, codec?, encrypt?, versionOf? })` → `{ ref, deduped }`; `deduped` is true iff the `file` row existed before this write.
- `get(ref, { signal? })` → `{ stream, contentType, size, sha256, filename? }` (streaming verification on read; **callers must consume to normal stream EOF for full integrity assurance**).
- `getBytes(ref, { maxBytes?, signal? })` → `{ bytes, ... }`; default in-memory cap is 32 MiB (`006` above limit).
- `stat(ref)` → `{ kind, filename?, contentType, size, sha256, createdAt, lastAccessAt, usageCount, meta?, quarantined }`; quarantined assets remain inspectable via `stat`.
- `list({ kind?, olderThan?, limit? })` → `FileRef[]` of non-quarantined assets ordered by `created_at ASC, id ASC`, with `createdAt < olderThan`; `meta` filter is reserved (`002` for any non-`undefined` value).
- `retain({ ref, refKind, refId })` / `release({ ref, refKind, refId })`: idempotently add/remove `usage` rows owned by the handle's `owner` with an allowed `refKind`.
- `quarantine({ ref, reason })`: transactionally marks every asset sharing that `sha256` quarantined and persists `filestore_blocklist`. No `unquarantine` API is exposed; quarantined/blacklisted content cannot be `get`/`retain` and replay via `put`/`import` fails with `005`.
- `sweep({ kind?, dryRun? })` → `{ removedFiles, removedAssets, freedBytes }`: assets with `usageCount > 0` are never evicted by TTL/quota; among unreferenced assets, quarantined ones are immediate candidates and ordinary ones are evicted by TTL or oldest-first for quota. `file` rows and physical blobs are deleted only when no `asset` references them. `dryRun` has zero side effects and matches a subsequent real run on unchanged state. `put` over quota fails with `006` and compensates by removing its newly created unreferenced blob — it never implicitly evicts other assets. Quotas never block `sweep`/`release`/`quarantine`.
- `stats()` → `{ files, assets, usages, bytes, perKind: { [kind]: { count, bytes } } }` (payload byte accounting).
- `verify({ ref, signal? })` → `{ ok, expectedSha256, actualSha256 }` (forensic check even on quarantined assets, no bytes returned); missing blob returns `{ ok: false, actualSha256: "" }` and marks the asset quarantined without blacklisting the hash so re-upload repair stays possible.
- `export({ kind?, limit?, signal? })` / `import(stream, { preserveUsages?, signal? })`: streaming NDJSON (`roost.filestore-export` v1), strict `entry → bytes* → end` state machine, 4 MiB line cap, ≤64 KiB raw chunks in canonical base64. A scoped `export` includes only assets visible to that handle and non-quarantined, and each entry's `usages` keeps only rows with `usage.owner === handle.owner` and `refKind ∈ allowedRefKinds` (when set), never leaking another owner's refKind or raw refId; root export remains complete. Import first pre-checks per-entry permissions (`allowedKinds`/`unknownKindPolicy` for `kind`, `allowedRefKinds` for every usage), then inserts the `asset` and all `usage` rows in one transaction; any failure rolls back that entry and removes newly written unreferenced blobs/temp files, leaving no file, asset or usage row behind. Returned `importedUsages` counts actual newly inserted distinct usage rows. Import recreates `usage` under the importing handle's `owner` (`preserveUsages` defaults to true; `false` skips usage rows and their refKind checks). Entries are individually atomic and the batch is not rolled back as a whole: when entry N fails, the error message appends only the integer count of fully imported assets. Archive `entry` rows carrying `owner` or unknown keys are rejected with `002`.
- `onFileEvent(handler)` → `Promise<() => void>`: synchronous callback list for `created` / `deleted` / `quarantined` / `swept` (`swept` carries aggregate counts only, no `ref`), with subscriber error isolation.
- `forScope(options)` → restricted view sharing the same underlying store; view `dispose()` closes only that view and unsubscribes its listeners, whereas root `dispose()` closes the shared store and connection (root `dispose()` is idempotent and returns the same Promise). Only the root handle may assign `owner`; a derived handle inherits the parent `owner` when omitted and rejects an explicit different `owner` with `002`. Every permission dimension can only stay the same or narrow along the derivation chain: `allowedKinds`/`allowedRefKinds` must be subsets of the parent sets, `allowQuarantine`/`allowSweep` cannot be requested as `true` when the parent is `false`, and a bound `scopeId` cannot change; widening attempts fail with `007`, and existing handles keep their permissions and usage counts unaffected.
- `dispose()`: blocks new calls (`010`), aborts in-flight work, bounded-cancels active streams and waits for in-flight tasks to clean staging files before closing backend and database.

### Scoped permission summary

`store.forScope({ owner, scopeId?, allowedKinds?, allowedRefKinds?, allowQuarantine?, allowSweep? })`:

- `put`: `kind` must be in `allowedKinds` (unrestricted kinds when unset); when `scopeId` is bound on the handle, an input `scopeId` may only be omitted or identical (`007` otherwise).
- `get`/`getBytes`/`stat`/`verify`: visible when `kind ∈ allowedKinds` (or no `allowedKinds` set) or `asset.owner === handle.owner`; existing but forbidden assets return `007`, nonexistent ones `003`.
- `retain`/`release`: operate only on `usage` rows with `usage.owner === handle.owner` and `refKind ∈ allowedRefKinds` (when set); modules can never release another owner's pins.
- `quarantine`/`sweep`: denied by default (`007`); when explicitly granted, scoped `sweep` only evicts unreferenced candidates owned by `handle.owner` (quota totals measured for that owner).
- `list`/`export`: include only visible, non-quarantined assets; scoped `export` keeps only the handle owner's usages with allowed `refKind` values while root export includes all usages; `import` assigns assets and `usage` rows to the importing handle's `owner` and enforces its `allowedKinds`/`allowedRefKinds`.
- `forScope` derivation: only the root handle assigns `owner`; derived handles inherit the parent `owner`, a different explicit `owner` fails `002`, and every permission dimension may only narrow (widening fails `007`).
- `onFileEvent`: delivers `created`/`deleted`/`quarantined` only for visible assets; aggregate `swept` events are delivered to every subscriber.

## MIME, filename and `meta` boundaries

- `filename` is display-only, 1–255 chars; rejects `/`, `\`, `..`, leading dot, trailing dot/space, drive prefixes, control characters and Windows device names (`CON`, `COM1`, etc.). It never enters physical paths.
- `contentType` must be bare lowercase `type/subtype` (≤128 chars, no parameters). Known binary MIME types must match sniffed magic families (PNG, JPEG, GIF87a+89a, WebP, BMP, AVIF, PDF, ZIP plus OpenXML/EPUB, MP3, OGG, MP4); `text/*` and `application/json` must contain neither NUL bytes nor binary signatures. Mismatches and disallowed HTML/SVG fail with `008`.
- `meta` must be a plain JSON-serializable object (rejects cycles, non-finite numbers, `undefined` properties, functions and non-plain instances), preserves key order and fits `maxMetaBytes` in UTF-8. Filestore never interprets `meta` (including `_v`) or deep-merges it into configuration. `meta`, filenames, paths and payload bytes never appear in error messages.

## Error codes

All public errors are `FileStoreError` (`name === "FileStoreError"`) without original sensitive `cause` objects attached:

| code | Constant | Meaning |
|---|---|---|
| `ROOST-E-FILES-001` | `IO_ERROR` | Storage/SQLite I/O failure, newer schema version or corruption |
| `ROOST-E-FILES-002` | `INVALID_INPUT` | Invalid config/parameter/kind/`filename`/`contentType`/`meta` or reserved field value |
| `ROOST-E-FILES-003` | `NOT_FOUND` | `FileRef` does not exist, or backing blob file is missing |
| `ROOST-E-FILES-004` | `INTEGRITY_ERROR` | Read-time hash/size/header mismatch, `expectedSha256` mismatch or corrupt archive structure/base64 |
| `ROOST-E-FILES-005` | `QUARANTINED` | Asset quarantined or content hash blacklisted (including replay) |
| `ROOST-E-FILES-006` | `QUOTA_EXCEEDED` | Over `maxFileBytes`/`maxBytes`/`maxEntries` or `getBytes` memory cap |
| `ROOST-E-FILES-007` | `PERMISSION_DENIED` | Unauthorized kind/owner/scopeId/refKind access or quarantine/sweep |
| `ROOST-E-FILES-008` | `MIME_MISMATCH` | Declared MIME contradicts magic, binary disguised as text, or disallowed HTML/SVG |
| `ROOST-E-FILES-009` | `ABORTED` | Cancelled by caller `AbortSignal` |
| `ROOST-E-FILES-010` | `STORE_CLOSED` | Called after `dispose()`, or aborted by `dispose()` while in flight |

## Evolution reservations

| Direction | Status | How to extend later |
|---|---|---|
| Backend extension (S3 etc.) | Abstraction and `file` backend implemented | Implement the five-method `FileStoreBackend` and inject `backend`; per-kind routing can be composed by a caller-supplied backend |
| Compression/encryption | `raw` and 10B header fields only | `codec: "zstd"` / `encrypt: true` fail with `002`; non-zero codec/flags fail on read with `004`; compression can wrap a backend later, encryption requires a new ADR |
| Kind extension | Open set implemented | Open `FileKind` plus `KNOWN_KINDS` constant, no hardcoded exhaustive `switch` |
| Metadata extension | Implemented | `meta` JSON and `_v` slot persisted verbatim |
| Search/vector index | Only `list.meta` field reserved | Non-`undefined` fails `002`; FTS/vector belong to a future search module consuming `list`/`stat`/`get` |
| Events/notification | Local sync callback list implemented | `onFileEvent` covers four event types; can move to kernel event bus later |
| Version history | Only `versionOf` field reserved | Any non-`undefined` value fails `002` |
| Access control | owner/refKind/scope/kind level implemented | `forScope` and `usage` row ownership isolation; fine-grained per-scope ACL later |
| Streaming I/O | Implemented | `ReadableStream` end-to-end for `put`/`get`, bounded `getBytes` |
| Retention policy extension | Four-field policy implemented, callback reserved | `retentionPolicy` callback fails `002`; declarative rules preferred later |

`manifest.platforms` truthfully declares `["node"]`: the current Android QuickJS bridge exposes text-only functions without a binary stream bridge; Android support opens once the host native side provides a streaming `FileStoreBackend`.
