---
id: ADR-0006-EN
title: ADR-0006 File storage foundation (files.store@1) and content-addressed storage contract
lang: en
type: adr
status: active
updated: 2027-01-01
tags: [adr, filestore, storage, cas, security]
summary: Defines the files.store@1 content-addressed blob layout, SQLite three-table index, reference and kind retention model, permission isolation, backend abstraction and ten evolution-headroom boundaries.
related: [ADR-0006, CONV-BOUNDARIES-EN]
translationOf: ADR-0006
---

# ADR-0006 File storage foundation (files.store@1) and content-addressed storage contract

This English document mirrors the Chinese main record [ADR-0006](./0006-filestore.md); on any difference the Chinese text prevails.

## Context

Inbound attachments, images, stickers, voice and generated files need shared content-addressed bytes, a metadata index, lifecycle retention and permission boundaries. Platform CDN URLs and `file_reference` values expire (Telegram MTProto `file-references` spec; Discord `ex`/`is`/`hm` CDN signing), and platform `file_id`/`file_unique_id` are neither interchangeable nor content hashes (Telegram `PhotoSize` and TDLib `remoteFile` docs). Koishi `ctx.assets` solves rehosting but couples URL fetching and public permanent links and hashes with sha1 into whole `buffer` values. Conduit issue #436 proposed `file`/`mxc`/`event reference` tables and `media/12/34/` sharding; its `next` branch implements `is_blocked_filehash` hash blacklists, `FileInfo{creation,last_access,size}` and filesystem/S3 backends. matrix-media-repo provides `forKinds` backend routing and hash-level quarantine. This ADR consolidates those lessons into a platform-neutral `files.store@1` contract and `@roost/filestore` implementation.

Types live in [packages/sdk/src/files.ts](../../packages/sdk/src/files.ts); boundary rules in [R-010](../../rules/R-010-file-storage.en.md) and [boundaries](../conventions/boundaries.en.md); plan alignment in [product-plan-v1.6](../plan/product-plan-v1.6.en.md); runtime constraints in [ADR-0001](./0001-monorepo-and-kernel-contract.en.md).

## Decision

### 1. Role, contract and L1 boundaries

- Package `@roost/filestore`, module `filestore`, `kind: "storage"`, `provides: ["files.store@1"]`, `permissions: ["storage", "fs:data"]`, `platforms: ["node"]`; `CONTRACTS.filesStore = "files.store@1"`.
- `filestore/src` imports no `node:*` or third-party package; `dependencies` contains only `workspace:*` refs to `@roost/kernel` and `@roost/sdk`. No Node `Buffer` usage; only Web/ECMAScript primitives (`Uint8Array`, `DataView`, `ReadableStream`).
- SQLite is opened via `host@1` `host.sql.open(dbFile)` (default `filestore/files.sqlite`, confined to instance `dataDir` by `resolveDataPath`). It never touches `storage-sqlite` tables. Binary bytes go through an injected `FileStoreBackend`; Node's default `file` backend comes from `@roost/host-node` `createNodeFileBackend` (or host `createFileBackend`).
- `put` accepts only `bytes` or `stream` — never URLs, and `filestore` never fetches from the network (no SSRF surface) or publishes public HTTP URLs. URL allowlisting, HTTPS/redirect/timeout checks belong to the attachment-fetch layer.
- Android `host-android` QuickJS-ng bridges are currently string-only (`__roost_fs_*`, `__roost_sha256(text)`), with a 16 MiB JS heap limit and no binary stream bridge. `platforms` therefore truthfully declares `["node"]`; Android/iOS open only after native streaming `FileStoreBackend` bridges land.

### 2. Storage layout and physical blob format

- Under instance `dataDir`:
  - SQLite: `<dataDir>/filestore/files.sqlite` (`dbFile` override must stay inside `dataDir`).
  - Blob: `<dataDir>/filestore/blobs/<sha[0:2]>/<sha[2:4]>/<full 64 lowercase hex sha256>` (2+2 hex fanout: ≤256 level-1 and ≤65536 level-2 directories, matching Conduit #436, matrix-media-repo and Synapse).
  - Temp files: `<dataDir>/filestore/blobs/.tmp/<uuid>.tmp` on the same filesystem (unique random names, never fixed `.tmp` names).
- Physical blob file = 10-byte header + payload:
  - `magic(4B)` = `"ROFS"` (`0x52 0x4F 0x46 0x53`), `version(u8)` at offset 4 = `1`, `codec(u8)` at offset 5 = `0` for `raw` (`1` reserved for `zstd`, refused today), `flags(u32 big-endian)` at offsets 6–9 = `0` (any non-zero flag refused).
- `file.sha256` and `file.size` always describe the logical payload (excluding the 10-byte header, uncompressed and unencrypted) — hash-before-codec like Borg `id_hash`, OSTree uncompressed hashes and restic plaintext storage IDs.
- Header encode/parse is a single pure implementation in `@roost/sdk` (`encodeBlobHeader`/`parseBlobHeader`). Backends validate headers on write/read, and `filestore` independently re-hashes the payload stream and checks size at EOF.

### 3. SQLite three-table index and migrations

Following `naming.md` `<module>_<name>` prefixes, logical `file`/`asset`/`usage` map to `filestore_file`/`filestore_asset`/`filestore_usage`, plus governance table `filestore_blocklist`:

| Table | Columns and constraints |
|---|---|
| `filestore_file` | `sha256 TEXT PRIMARY KEY`; `size INTEGER NOT NULL`; `created_at INTEGER NOT NULL`; `last_access_at INTEGER NOT NULL` |
| `filestore_asset` | `id TEXT PRIMARY KEY` (`FileRef`); `kind TEXT NOT NULL`; `filename TEXT`; `content_type TEXT NOT NULL`; `sha256 TEXT NOT NULL REFERENCES filestore_file(sha256) ON DELETE RESTRICT`; `owner TEXT NOT NULL`; `scope_id TEXT`; `created_by TEXT NOT NULL` (deterministic origin JSON); `meta TEXT`; `quarantined INTEGER NOT NULL DEFAULT 0`; `quarantine_reason TEXT`; `created_at INTEGER NOT NULL` |
| `filestore_usage` | `owner TEXT NOT NULL`; `ref_kind TEXT NOT NULL`; `ref_id TEXT NOT NULL`; `asset_id TEXT NOT NULL REFERENCES filestore_asset(id) ON DELETE RESTRICT`; `created_at INTEGER NOT NULL`; `PRIMARY KEY (owner, ref_kind, ref_id, asset_id)` |
| `filestore_blocklist` | `sha256 TEXT PRIMARY KEY`; `reason TEXT NOT NULL`; `created_at INTEGER NOT NULL` |

- Indexes on `asset(sha256)`, `asset(kind, created_at)`, `asset(owner)`, `asset(scope_id)` and `usage(asset_id)`. Every value uses `?` binding; the sole interpolated pragma `busy_timeout` is validated to integer `0..60000`.
- Composite identities are native multi-column keys (no delimiter concatenation, R-006); `usage` rows are unique tuples rather than mutable counters, so `retain` is idempotent and `release` cannot produce negative counts.
- `PRAGMA foreign_keys = ON`; FK `RESTRICT` prevents deleting an `asset` referenced by `usage` or a `file` referenced by `asset`. Schema migrations record `module = 'filestore', version = 1` in `roost_schema_migrations` inside one `BEGIN IMMEDIATE` transaction (honoring `PRAGMA user_version` newer-than checks); newer schemas fail closed without modifying the file.

### 4. References, retention and quota

- Each `put` creates a new `asset` row and opaque `FileRef` (`fil_` + 32 lowercase hex chars). Identical content reuses one `file` row and physical blob (`deduped: true` when it already existed) while keeping distinct logical `FileRef`s so kind/meta/filename do not collide. `file` reference count equals the number of `asset` rows pointing to it.
- Retention hangs on `usage`:
  - Assets with `usageCount > 0` are never evicted by TTL or quota during `sweep`.
  - Unreferenced (`usageCount === 0`) assets are TTL-eligible when `ttlMs > 0` and `now - asset.created_at >= ttlMs` (creation-based clock; reads do not extend TTL). When a kind exceeds `maxEntries` or `maxBytes` (`> 0` caps), `sweep` evicts unreferenced non-quarantined assets oldest-first (`created_at ASC, id ASC`) until within limits. Quarantined unreferenced assets are immediate sweep candidates.
  - `file` rows are deleted only when no `asset` references their `sha256` (transactional `NOT EXISTS` plus FK `RESTRICT`). `freedBytes` and `stats().bytes` sum logical `file.size`.
- Zero in `ttlMs`/`maxBytes`/`maxEntries` disables that cap; `maxFileBytes` must be a positive safe integer. Policy precedence: built-in kind default < `defaultKindPolicy` < `kinds[kind]`; policy maps are prototype-less and `Object.hasOwn`-looked-up; unknown config/policy keys fail with `002`.

| kind | `ttlMs` | `maxBytes` | `maxFileBytes` | `maxEntries` |
|---|---:|---:|---:|---:|
| `inbound-attachment` | 604800000 | 536870912 | 20971520 | 10000 |
| `image` | 2592000000 | 536870912 | 20971520 | 10000 |
| `sticker` | 0 | 268435456 | 5242880 | 10000 |
| `audio` | 2592000000 | 536870912 | 52428800 | 5000 |
| `document` | 7776000000 | 1073741824 | 52428800 | 5000 |
| `generated` | 2592000000 | 536870912 | 52428800 | 5000 |
| `temp` | 86400000 | 134217728 | 10485760 | 2000 |

- `FileKind` is an open string set (`... | (string & {})`) with `KNOWN_KINDS` listing the seven built-ins. Kind names must match `/^[a-z][a-z0-9-]{0,63}$/` (else `002`). Unknown well-formed kinds use resolved `temp` policy (merged with `defaultKindPolicy` and any `kinds[kind]` override) under default `unknownKindPolicy: "temp"`, or fail new `put` with `002` under `"reject"`. `"reject"` never strands existing rows (`get`/`sweep` still use fallback policies). No exhaustive `switch` over kinds.
- Quota enforcement: `maxFileBytes` is checked per chunk during temp streaming; `maxBytes`/`maxEntries` are pre-checked before streaming and re-checked inside the commit transaction. Over-quota `put` fails with `006` and compensating cleanup of newly created unreferenced blobs — it never silently deletes other assets. Cleanup happens only via explicit `sweep` (with exact `dryRun` simulation). Quotas never block `sweep`/`release`/`quarantine`. No background timers and no inline eviction inside `put`.

### 5. Write ordering, concurrency and crash consistency

- Ordering: stream to unique temp + fsync → compute sha256 and check `accept`/blocklist and `expectedSha256` before final commit → atomic non-overwriting CAS placement → single `BEGIN IMMEDIATE` synchronous transaction re-checks blocklist/quota and inserts `file`/`asset` → commit before returning success.
- Non-overwriting placement uses `fs.link(tmp, final)` (fails `EEXIST` if present) with `copyFile(..., COPYFILE_EXCL)` fallback where hard links are unsupported. An existing target must be a regular non-symlink file of matching size or is refused; existing blobs are never overwritten.
- Failures clean temp files in `finally` and best-effort remove newly committed blobs that have no `asset` rows. Crash-leftover orphan blobs are reaped by `sweep` only after `orphanMinAgeMs` (default 60 s grace, OSTree `--keep-unreferenced-younger-than` principle). `sweep` commits DB reference removal before deleting backend blobs, so a crash leaves at worst an orphan blob, never a live `asset` pointing to a missing blob.
- Per instance, `put` and `sweep` serialize on one Promise-chain mutex. SQLite transactions never span `await`; cross-instance concurrency relies on WAL, `busy_timeout`, `BEGIN IMMEDIATE` and FK `RESTRICT`.

### 6. Quarantine and read-time hash verification

- `quarantine({ ref, reason })` inserts into `filestore_blocklist` and marks all assets with that `sha256` quarantined in one transaction (reason stripped of control chars, ≤512 chars stored, ≤120 chars in event summaries).
- Blocklist rows survive `file`/`asset` deletion (GC never erases replay protection). Subsequent `put`/`import` of that sha256 fails with `005` before/without committing a usable asset.
- `get` and `retain` reject if `asset.quarantined` or `sha256` is blocklisted (DB or in-memory `blockedSha256` set). `stat` remains available for audit (`quarantined: true`); `list` omits quarantined assets. There is no module-facing `unquarantine` method.
- `get` returns a payload stream that hashes and counts bytes until EOF: callers must read to normal completion for full integrity. Byte-count overflow fails before enqueueing the excess chunk; hash/size mismatch or invalid header triggers synchronous quarantine + blocklist + in-memory `blockedSha256` + `quarantined` event, then errors the stream with `004` without crashing the process.
- Missing underlying blob fails readably and marks related assets quarantined (`missing-blob`) without permanently blocklisting the sha256 (allowing repair). `verify({ ref })` performs full-stream hash verification returning `{ ok, expectedSha256, actualSha256 }` (`actualSha256: ""` when missing; allowed on quarantined assets for forensics without returning bytes; mismatches also quarantine).

### 7. MIME magic and metadata safety

- `filename` is display-only metadata (1–255 chars; rejects `/`, `\`, control chars, `..`, leading-dot names, Windows drive prefixes) and never touches paths. `contentType` is lowercase bare `type/subtype` (no parameters, ≤128 chars).
- Bounded prefix sniffing (buffered and replayed without loss) recognizes PNG, JPEG, GIF, WebP, BMP, AVIF, PDF, ZIP/OpenXML, MP3, OGG and MP4 families. Declared known binary MIMEs must match their magic family (`008` on mismatch). `text/*` and `application/json` reject NUL bytes or binary signatures in the prefix.
- Active content (`text/html`, `image/svg+xml`, or HTML/SVG markup sniffed in prefix) is rejected with `008` when `allowActiveContent` is `false` (default). Even when `true`, HTML/SVG bytes cannot be disguised as `image/png` etc.
- `meta` must be a plain JSON-serializable object (`[key: string]: unknown`, `_v` opaque schema slot) with serialized UTF-8 size ≤ `maxMetaBytes` (default 32768); it is stored verbatim, never deep-merged into config objects, and never echoed in errors/logs.
- `FileRef` is regex-checked and used only as a SQL parameter; backend keys must match `/^[0-9a-f]{64}$/` and `list(prefix)` accepts only `""` or 1–4 hex chars. Backend path resolution `lstat`-checks every segment and refuses symlinks/junctions, uses `O_NOFOLLOW` where available and `fstat` regular-file checks.

### 8. Permission and isolation model

Isolation combines per-instance `dataDir` with `owner` (handle/module principal), `scope_id` (e.g. `resolveScopeId` `scp2_` id) and `kind`. Root handles have full instance access. `store.forScope(options)` creates a restricted view sharing the underlying store (view `dispose()` only invalidates the view; root `dispose()` closes the underlying store):

| Operation | Root handle | `forScope` restricted view |
|---|---|---|
| `put` | Any valid kind | `kind` within `allowedKinds` if set; `scopeId` cannot differ from a bound scope (`007`) |
| `get`/`stat`/`getBytes`/`verify` | All | Asset `kind` in `allowedKinds` or `asset.owner === handle.owner`; otherwise `007` (missing `003`) |
| `retain` | Any valid `refKind` | Requires `refKind` in `allowedRefKinds` if set; writes `usage.owner = handle.owner`; rejects quarantined (`005`) |
| `release` | Deletes only rows with `usage.owner === handle.owner` | Same (`owner` + `refKind`); can never release another owner's usage |
| `quarantine` | Allowed | Denied (`007`) unless `allowQuarantine: true` and asset visible |
| `sweep` | Allowed | Denied (`007`) unless `allowSweep: true`; then only evicts unreferenced assets owned by `handle.owner` (and their orphaned blobs), never other owners' assets |
| `list` | Filtered set | Visible non-quarantined refs only |
| `export`/`import` | Full | Scoped export; imported rows are owned by the importing handle's `owner`, never by archive-supplied `owner` |
| `onFileEvent` | All instance events | Only events for visible assets; `swept` carries aggregate counts only |

### 9. Backend abstraction (`FileStoreBackend`) and S3 reservation

Five async methods (`put`, `get`, `delete`, `stat`, `list`) plus `readonly name: string`. `put` supports `maxBytes`, `expectedSha256`, pre-commit `accept(sha256)` and `signal`. Backends persist framed objects, compute payload sha256 incrementally and return payload-only streams on `get`. `filestore` cross-checks returned `key`/`size` with its own pure-TS streaming `Sha256`. Selecting `backendKind: "s3"` without an injected custom `backend` instance fails with `002`; callers can already inject custom or kind-routing `FileStoreBackend` wrappers.

### 10. Ten evolution-headroom items (implemented vs contract-only)

| Item | Status now | Frozen contract and future hook |
|---|---|---|
| Backend extension | Implemented abstraction + `file` backend | `FileStoreBackend` interface; S3 later as an injected backend without changing `FileRef` |
| Compression / encryption | `raw` implemented; rest contract-only | `codec` other than `"raw"` fails `002`; `encrypt` allows only `undefined`/`false`, rejects `true`/non-boolean with `002`; header carries version/codec/flags |
| Kind extension | Implemented | Open `FileKind` + `KNOWN_KINDS`; unknown kinds fall back to `temp` policy (or reject new `put` via `unknownKindPolicy`) |
| Metadata extension | Implemented | `FileMeta` JSON object with index signature and opaque `_v`; `maxMetaBytes` bound |
| Search / vector index | Contract-only | `list` implements `kind`/`olderThan`/`limit`; `list.meta` rejects with `002` when defined (never silently ignored); FTS/vector owned by a future search module |
| Events / notification | Local sync list implemented; bus reserved | `onFileEvent(handler): Promise<() => void>` emits `created`/`deleted`/`quarantined`/`swept` synchronously to an in-process list with error isolation; later kernel event bus |
| Version history | Contract-only | `versionOf` defined → `002`; future version-chain ADR |
| Access control | Implemented at scope/kind/owner/`refKind` | Usage rows scoped to owner and `allowedRefKinds`; kind quotas from runtime config; finer per-scope ACL later |
| Streaming I/O | Implemented | `put` accepts `stream` (or `bytes`, exactly one); `get` returns `ReadableStream`; `getBytes` is bounded; streaming `export`/`import` with bounded line buffers |
| Retention policy extension | TTL/quota objects implemented; callback reserved | Per-kind `{ ttlMs, maxBytes, maxFileBytes, maxEntries }`; `retentionPolicy` passed → `002` |

### 11. Error codes (`ROOST-E-FILES-NNN`)

Errors are `FileStoreError` instances with stable codes and redacted fixed messages: never echoing raw filenames, paths, URLs/query strings, `refId`, `meta`, payload bytes, SQL bound parameters or raw OS/SQL error text, and not attaching unredacted underlying errors via `cause` (R-009).

- `001` `IO_ERROR`: disk full, read-only, FS/SQLite I/O failure.
- `002` `INVALID_INPUT`: invalid config/kind/injection/unknown config or policy key/reserved-field value/bad `filename`/`contentType`/`meta`/limits.
- `003` `NOT_FOUND`: `FileRef` not found.
- `004` `INTEGRITY_ERROR`: read hash/size mismatch, bad blob header/version/codec/flags, `expectedSha256` or import verification failure, malformed archive.
- `005` `QUARANTINED`: asset quarantined or sha256 blacklisted (`get`/`retain`/`put`).
- `006` `QUOTA_EXCEEDED`: kind `maxFileBytes`/`maxBytes`/`maxEntries` exceeded.
- `007` `PERMISSION_DENIED`: unauthorized kind/owner/scopeId/`refKind` or ungranted scoped `quarantine`/`sweep`.
- `008` `MIME_MISMATCH`: magic mismatch, binary disguised as text, or disallowed HTML/SVG active content.
- `009` `ABORTED`: caller `AbortSignal` cancellation.
- `010` `STORE_CLOSED`: called after `dispose()` or handle closed (also used when `dispose` aborts in-flight streams).

### 12. `export` / `import` round-trip (matrix item 12)

- `export` streams NDJSON bytes: header line `{"type":"header","format":"roost.filestore-export","version":1,"createdAt":...}`, then per asset an `entry` line (`kind`, optional `filename`, `contentType`, `sha256`, `size`, optional `meta`, `usages: [{refKind, refId}]` — never `owner`), then `bytes` lines (`{"type":"bytes","b64":"..."}`, ≤64 KiB raw bytes per chunk), then an `{"type":"end"}` line. Export reads via the verified read path so corrupt blobs abort export rather than being silently archived as good.
- `import` parses line by line (max line length 4 MiB, overlong → `002`; unknown `version`/`format` → `002`; strict `entry → bytes* → end` state machine → `004` on structural errors). Each entry is decoded to a stream into `put` (enforcing blocklist, MIME, `expectedSha256`, quota and permissions) with a fresh `FileRef`; usages are re-retained under the importing handle's `owner` when `preserveUsages` is true (default). Entries commit atomically one by one (batch is not transactional); on mid-batch failure the thrown message carries only the integer count of prior imported assets. Round-trip preserves kind/filename/contentType/size/sha256/meta/payload bytes and (by default) usage reference counts while sharing identical content blobs.

### 13. Lifecycle and bounded cleanup

`filesStoreModule` (`inject: [CONTRACTS.host]`) refuses duplicate `files.store@1` registration (`002`), closes its DB on any `apply` failure (R-007), and on module dispose removes the service before closing the store. Root `FileStore.dispose()` is idempotent: blocks new calls (`010`), clears handlers, issues non-blocking best-effort cancels to active readers (plus internal abort signal so pending `read()` loops exit and clean temp files), and closes the owned `HostDatabase` (no leftover timers, handles or `.tmp` files). External `AbortSignal` raises `009`; stream cancellation races a ≤200 ms timeout and always clears that timer in `finally`.

## Alternatives and rejection rationale

1. **Returning `sha256` as `FileRef` directly**: rejected — couples logical identity and metadata TTL to content bytes and leaks physical addressing.
2. **Conduit #436 global `file` TTL deleting `file` then dangling `mxc`**: rejected — can delete files still referenced by live `mxc` entries and cannot vary retention per kind.
3. **Blobs inside SQLite BLOB columns**: rejected — page bloat, VACUUM/backup cost and lock contention (Signal keeps encrypted attachments as separate files for this reason).
4. **Custom JSON snapshot + JSONL WAL**: rejected — hand-rolled compaction/recovery duplicates what SQLite WAL and transactions already provide.
5. **CDC chunking (restic Rabin, casync/Borg buzhash), pack files, IPFS / erasure coding / multi-node**: rejected — over-engineered for single-node file-level dedup, heavy random-access/GC complexity, and casync's caller-supplied CLI root list can delete live chunks when omitted.
6. **Koishi-style `put(url)`/`transform(content)` with internal fetching or public permanent links**: rejected — pulls SSRF/download policy into storage and leaks scope-protected files through public URLs.
7. **Built-in FTS/vector or Typesense sync**: rejected — Immich removed Typesense in v1.91.0 citing >1000 lines of dual-store sync burden and long index reload/memory issues; `dsh-roost` measured `unicode61` Chinese tokenization gaps; silently ignoring `list.meta` would return unfiltered data.
8. **Scoped handles defaulting to `quarantine`/`sweep`**: rejected — both affect shared/global state; least privilege requires explicit grants.

## Open questions

1. Hashing and nonce strategy under static encryption (plaintext sha256 leaks content equality; deterministic/convergent encryption leaks equality too) and keychain integration (plan §2.27).
2. Multi-backend routing/migration (`forKinds` style) and whether `file` needs a `backend` column in schema v2 when blob locations differ.
3. Whether future `retentionPolicy` should be a declarative rule DSL instead of arbitrary functions (safety, bounded execution, `dryRun` purity).
4. Whether `list.meta` ever opens a bounded equality subset or stays delegated to an external search module that also purges vectors on quarantine/deletion (Chinese tokenizer limits).
5. Migration from local `onFileEvent` list to kernel event names (`file.created`/`file.deleted`/`file.quarantined`/`file.swept`) with async delivery and worker-proxy semantics.
6. Who schedules periodic `sweep` (runtime scheduler vs maintenance command) and production `maxBytes` defaults.
7. Version-chain schema once `versionOf` is enabled and how versions share or hold `usage` pins.

## Consequences

SDK gains `files.ts` exports and `CONTRACTS.filesStore` without changing `Message`/`HostApi`/`HostFs`. `host-node` exposes the Node `file` backend factory; `filestore` remains L1-pure and independent from Depot's package CAS (`~/.roost/store/<name>@<version>/<sha256>/`), with separate directories and lifecycles.
