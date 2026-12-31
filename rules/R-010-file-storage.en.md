<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-010 File storage and content-addressed asset boundaries

## Identifier

R-010

## Source

File-storage foundation security design audit and threat model (architecture decision `ADR-0006`, [0006-filestore.en.md](../docs/adr/0006-filestore.en.md)); extends `R-006`–`R-009` boundary governance from postmortems `PM-0001` and `PM-0002` and [boundaries.en.md](../docs/conventions/boundaries.en.md).

## Rule

1. **L1 and host boundaries**: `@roost/filestore` sources must not import `node:*` modules or third-party runtime packages and must not use Node `Buffer` for binary data. SQL goes only through `host@1` `host.sql` to its dedicated database; physical bytes go only through an injected `FileStoreBackend`. `put` accepts only `bytes` or `stream` — never URLs fetched by the store. It must not read/write `storage-sqlite` or Depot package-store directories.
2. **Write-once blobs, atomic placement, read-time hash checks**: physical blob paths derive solely from 64-char lowercase hex SHA-256 (`filestore/blobs/<aa>/<bb>/<sha256>`, with a 10-byte `magic "ROFS" + version(u8) + codec(u8) + flags(u32 BE)` header; hashes cover payload excluding the header). Writes must stream to a unique random temp file on the same filesystem, fsync and check sha256/`expectedSha256` before atomic non-overwriting commit (`link` or `COPYFILE_EXCL`). Overwriting existing blobs, fixed `.tmp` names, and delete-before-write are forbidden. Read streams re-hash payload and size up to EOF; hash/size/header failures must quarantine assets sharing that sha256, persist a sha256 blocklist entry, immediately block that hash in process memory and raise `ROOST-E-FILES-004` — never crash the process or return corrupt bytes as success.
3. **Path and symlink defenses**: `FileRef` (`fil_<32 hex>`), sha256, kind, scopeId and filename must never be concatenated into filesystem paths without strict validation. Backend keys must match `/^[0-9a-f]{64}$/` and `list` prefixes must be `""` or 1–4 hex chars. Backends `lstat` every path segment and refuse symlinks/junctions (`isSymbolicLink()`), use `O_NOFOLLOW` where available and `fstat` regular-file checks. `filename` is display-only metadata (rejects separators, `..`, drive letters and control chars) and never enters paths.
4. **MIME and untrusted-content boundaries**: never trust extensions or caller-supplied MIME alone. Declared known binary MIMEs must match magic-byte families (`ROOST-E-FILES-008` on mismatch); `text/*`/`application/json` prefixes must not contain NUL bytes or binary signatures. HTML/SVG active content and declared `text/html`/`image/svg+xml` are rejected by default (`allowActiveContent: false`), and even when enabled HTML/SVG bytes cannot be disguised as `image/png` etc. `meta` must be a JSON-serializable plain object bounded by `maxMetaBytes`, never interpreted or deep-merged into config objects.
5. **Kind isolation and open-set safety**: `kind` is an open string set whose names must match `/^[a-z][a-z0-9-]{0,63}$/`; policy maps must be prototype-less or `Object.hasOwn`-guarded against prototype pollution. Unknown well-formed kinds default to the `temp` policy or reject new `put` with `002` under explicit config, while existing rows remain readable and sweepable; no hardcoded exhaustive `switch`. Per-kind `{ ttlMs, maxBytes, maxFileBytes, maxEntries }` quotas are independent and must be non-negative safe integers (`maxFileBytes` positive); anything else fails with `002`.
6. **Retention, reference safety and safe cleanup**: retention is decided on `usage` — **no asset with `usageCount > 0` may be evicted by TTL or quota**. Only assets with zero `usage` rows may be evicted by `sweep` under kind TTL (measured from `asset.created_at`) and quotas; a `file` row is deleted only when no `asset` references it (transactional `NOT EXISTS` plus `ON DELETE RESTRICT`). `sweep` must commit DB reference removal before deleting backend blobs, support side-effect-free accurate `dryRun`, and honor `orphanMinAgeMs` grace before reaping orphan blobs to avoid racing concurrent `put`s. Over-quota `put` fails with `006` and compensating cleanup of newly created unreferenced blobs, never evicting other assets implicitly; quotas never block `sweep`/`release`. `put`/`sweep` serialize under a mutex and never hold a SQLite transaction across `await`.
7. **Quarantine and replay prevention**: `quarantine` marks the asset quarantined and inserts its `sha256` into `filestore_blocklist`. Blacklist entries are independent of `file`/`asset` lifetimes and continue rejecting same-hash `put`/`import` replays (`005`) after assets are swept. Quarantined or hash-blocked assets reject `get` and `retain` (`005`). No module-facing `unquarantine` API is exposed. Read-time corruption triggers automatic quarantine and blacklisting with both persistence and an in-memory fail-closed set.
8. **Permissions and cross-scope isolation**: `retain`/`release` may only touch `usage` rows owned by the handle's `owner` with `refKind` allowed for that handle (`usage` PK includes `owner`); no module can `release` another module's usage. Restricted handles may `get`/`stat`/`list` only authorized `kind` or own-owner assets. A scope-bound handle cannot forge another `scopeId` in `put` (`007`). Restricted handles deny `quarantine` and `sweep` by default unless explicitly granted (`allowQuarantine`/`allowSweep`), and a granted scoped `sweep` cleans only unreferenced assets owned by that handle. Restricted event subscriptions deliver only visible-asset events and never leak cross-scope `FileRef`s.
9. **Explicit rejection of unsupported config and reserved fields (`002`)**: reject — never silently ignore — `codec` other than `"raw"`; `encrypt` equal to `true` or non-boolean (`undefined`/`false` allowed); `versionOf !== undefined`; kind policy `retentionPolicy !== undefined`; `list.meta !== undefined` (preventing false-filter results); `backendKind` other than `"file"` without a custom `backend` instance; and unknown top-level config keys or unknown kind-policy keys.
10. **Redaction, cancellation, bounded streams and atomic lifecycle**: errors and events must not contain raw filenames, paths, URLs (including signed query strings), `refId`, `meta` content, payload bytes or raw OS/SQL error messages; external errors do not attach unredacted underlying errors as `cause`. Streams check `AbortSignal` per chunk (`009` on external abort), and `reader.cancel()`/cleanup races a ≤200 ms timeout with `finally` timer cleanup or is non-blocking best-effort. `dispose()` is idempotent, blocks new calls (`010`) and leaves no DB handle, timer or `.tmp` files. A failing module `apply` closes opened DB handles and rolls back in reverse with no leftover service or handle (R-007).

## Gate / Test

- `pnpm check:gates` (`l1` enforces zero `node:*` imports and `workspace:*` dependencies for `filestore`; `module-size` checks package budgets; `docs` checks paired ADR/rule/boundaries files and banned patterns).
- Negative tests in `@roost/filestore` and `@roost/sdk` cover dedup and single blob, read-time corruption quarantine/blocklist/replay denial, per-kind TTL/quota with `usage` pinning, cross-`owner`/`refKind`/`scopeId`/`allowedKinds` permission denial, path traversal/absolute path/symlink/junction refusal, MIME magic and HTML/SVG disguise refusal, concurrent put/sweep and multi-instance shared DB, ENOSPC/read-only/write-failure temp cleanup, invalid config and reserved-field `002` matrix, `dispose` handle/stream cleanup, `export`/`import` round-trip, and mutation (sabotage) proofs on critical branches.
- Code reviews verify this rule against the file-management section of `docs/conventions/boundaries.en.md`.

## Effective version

0.1.0 (effective immediately when `files.store@1` contract is frozen).

## Status

active

## Related documents

`docs/adr/0006-filestore.en.md`, `packages/sdk/src/files.ts`, `packages/filestore/README.en.md`, `docs/conventions/boundaries.en.md`, `docs/plan/product-plan-v1.6.en.md`.
