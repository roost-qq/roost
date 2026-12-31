---
id: CONV-BOUNDARIES-EN
title: Boundary and secure-default conventions
lang: en
type: convention
status: active
updated: 2027-01-01
tags: [conventions, security, boundaries]
summary: Mandatory boundary conventions for identity, key encoding, rejecting unsupported config, fail-closed security controls, install rollback, redaction/cancellation and file storage (R-010), plus a negative-test checklist.
related: [CONV-BOUNDARIES, ADR-0006-EN]
translationOf: CONV-BOUNDARIES
---
<!-- SPDX-License-Identifier: MPL-2.0 -->

# Boundary and secure-default conventions

This convention details `R-006`–`R-010` for the kernel, SDK, all official modules and shells; code review, change descriptions and the acceptance checklist all enforce it (sections 1–8 mainly map to `R-006`–`R-009`; section 9 maps to file storage `R-010`).

## 1. Identity and key encoding (R-006)

- Identities must be parsed structurally; never pack multiple semantics into unescaped strings and compare loosely:
  - `platform:id` is a **platform-qualified identity** (split on the first `:`; later colons belong to the id) and matches only when both platform and id equal the target.
  - Entries without `:` are **platform-agnostic raw ids** and match only `target.id`.
  - Entries with empty parts never match; no loose fallbacks such as `qualified === id`.
- Composite fields used as map/store keys (`scopeId`, group-switch key, switch state, cache keys) must use structural encoding or reversible escaping (length prefix, `encodeURIComponent`, JSON array) with collision tests for separators and special characters; no bare `a:b:c` concatenation or `join(SEPARATOR)` without collision assertions.
- Security matching must be explicit and default-deny: missing, empty or malformed entries never match.

## 2. Explicit rejection of unsupported config (R-006)

- Fields typed as future "extension points" must be **validated and explicitly rejected** with a readable error until implemented; never silently ignored or treated as defaults (e.g. `ScopePolicy` `group: "per-member" | "hybrid"`, `memoryScope`, `threadInherit`).
- Reserved fields (e.g. provider `extra` must not override `model`/`messages`/`stream`/`temperature`/`max_tokens`) must be rejected rather than relying on spread order.
- Config load failures must be readable and must not echo secrets or raw credentials.

## 3. Security controls fail closed (R-006)

- Permissions, group switches, allow/deny lists, rate limits and secret checks must **deny by default** when read/write fails and must report readable failures; never swallow errors into a default-allow catch, and never report success when persistence failed.
- Development fallbacks (e.g. storage not provided) are allowed only as explicit, warned, documented exceptions; when a persistent store exists, writes must succeed before memory/confirmation updates; read errors keep the last known denied state or deny when unknown.
- Failure states must not allow later requests through; log redacted reasons and fallback counts.

## 4. Install and lifecycle atomicity (R-007)

- Side effects of module `apply`/`start` (listeners, services, timers, child plugins, open handles) must be reversible: on any failure release completed steps in reverse order, leaving no listener/service/timer/handle; a failed re-install must not change the running instance's behaviour.
- When `apply` throws synchronously or rejects asynchronously, the kernel must run the fiber's registered disposers and mark `DISPOSED`; modules must also roll back their own failure paths rather than relying solely on the kernel.

## 5. Redaction surfaces (R-009)

- The secret set must cover all credential material: primary key, `authorization`/`proxy-authorization`/`x-api-key`/`api-key`/`cookie`, and custom headers whose names contain `token`/`secret`/`key`/`auth`.
- All outward errors and logs must pass a single redaction gate:
  - top-level message, `cause` chain (including nested causes), `statusText`, response body summaries, stream `error` objects, `onDelta` callback exceptions, config/request validation errors, agent error logs and error replies;
  - never log full user message bodies or raw provider-echoed payloads; keep only safe categories, status codes and truncated summaries.
- Cron/debug/metrics output follows the same rule; headers, tokens and apiKeys never enter reports or logs.

## 6. Cancellation, timeouts and bounded cleanup (R-009)

- Every wait and cleanup must be bounded or cancellation-aware:
  - streaming checks the abort signal at each event/callback boundary (no remaining events in the same chunk after abort) and rejects with a readable `aborted` error;
  - retry backoff/polling waits race caller `AbortSignal`/module `dispose()` and end immediately without starting another attempt;
  - resource cleanup (`reader.cancel()`, closing handles) uses a timeout or non-blocking best-effort cancel so requests/unloads never hang forever;
  - timers and listeners are cleaned after timeout, abort or failure.

## 7. Event origin and cross-tenant isolation (R-008)

- Event-driven modules must filter by message origin: at least `platform` and `botAccount/botId` (plus `channel`/tenant where relevant); never send all inbound messages through a fixed adapter service.
- Verify adapter/account match before sending (multi-bot resolves adapters/accounts by `platform + botAccount`); never route A's context or replies to B's platform/account/member.
- Multi-platform/multi-bot/multi-member shared-context capabilities require passing the negative tests before deployment; reject/disable them while unimplemented.

## 8. Negative-test and acceptance checklist (mandatory)

Every feature/fix touching these boundaries must add failing-first negative tests and report them:

1. Cross-platform/cross-bot/cross-member origin isolation (forged events, shared context, fixed adapter names);
2. Identity spoofing (`platform:id` vs raw id collision, multiple colons, empty parts, case/whitespace);
3. Key-encoding collisions (separators, empty strings, `:`/control characters in fields);
4. Unsupported config/reserved fields/malformed URLs/invalid input explicitly rejected;
5. Security-control failure injection (store read/write throws, missing service, timeout) → default deny and no false success;
6. Install/uninstall failure injection (duplicate install, partial apply failure, cleanup throws) → no leftover listeners/services/handles;
7. Secret-redaction surface assertions (nested errors, cause chain, statusText, custom headers, callback exceptions, logs);
8. Cancellation/timeout/bounded cleanup (never-resolving streams/cancel/waits, abort mid-chunk, abort during backoff, dispose abort);
9. Cross-module composition scenarios (negative paths involving at least two merged modules);
10. File-storage boundaries (`R-010`): read-time tamper quarantine and replay blocking, unauthorized `usage` release, path/symlink escape, MIME spoofing, unsafe sweep of pinned/unowned assets and silently ignored reserved fields.

During acceptance the acceptor must construct these probes independently (not merely rerun tests) and confirm re-injecting the old defect is intercepted by tests.

## 9. File storage and content-addressed assets (R-010)

This section is enforced together with [R-010](../../rules/R-010-file-storage.en.md) ([中文](../../rules/R-010-file-storage.md)) and [ADR-0006](../adr/0006-filestore.en.md) for `files.store@1` (types in [packages/sdk/src/files.ts](../../packages/sdk/src/files.ts)). Any module handling attachments, images, stickers, audio, generated files or binary payloads beyond metadata size must use `files.store@1` rather than private unmanaged file caches inside `dataDir`.

- **Separate content identity from logical identity**: blobs are addressed by payload SHA-256 (`filestore/blobs/<aa>/<bb>/<sha256>`) under a fixed 10-byte header; callers receive only opaque `FileRef` values, never raw sha256 addresses, physical paths or expiring signed URLs as durable file identifiers. Platform `file_id`/signed URLs are external source handles whose expiry is handled by the source-fetch layer.
- **Write-once and atomic commit**: stream to a unique random temp file on the same filesystem, fsync and verify hash, then commit atomically without overwriting; never overwrite existing blobs or delete-before-write. Commit `file`/`asset` rows in a single synchronous transaction only after the blob is durably placed; on removal commit reference deletion before deleting backend objects, and clean temp or newly unreferenced blobs on failure.
- **Permission matrix and ownership**: `asset` rows record `owner` and `scope_id`, and `usage` rows use `(owner, ref_kind, ref_id, asset_id)` as primary key. Modules may `retain`/`release` only their own `usage`; restricted handles read only authorized `kind` or own-owner assets and cannot forge `scopeId`; `quarantine` and `sweep` are denied by default on restricted handles, require explicit grants, and restricted `sweep` cleans only assets owned by that handle. Scoped event subscriptions deliver only visible-asset events.
- **Retention and cleanup red lines**: assets referenced by any `usage` row are never evicted by TTL or quota. Only `usageCount === 0` assets are eligible for explicit `sweep` under kind TTL (from `created_at`) and quota; `file` rows are removed only with zero `asset` references (transactional re-check plus FK `RESTRICT`). Over-quota `put` rejects and cleans up its new unreferenced writes without implicit eviction; `dryRun` has zero side effects.
- **Quarantine and anti-replay**: quarantine blocks both content reads and future writes of the same `sha256` (`filestore_blocklist` persists across GC). Read-time hash mismatch completes quarantine and blocklisting (including an in-memory blocking set) before erroring the stream. Regular modules cannot clear blacklists.
- **Input and type validation**: filenames are display-only and reject separators/`..`/drive letters/control characters; MIME is verified by magic bytes with HTML/SVG active spoofing refused by default; `kind` is an open string set guarded by a strict charset allowlist and prototype-less policy maps. `meta` is opaque JSON, never written to errors/logs or deep-merged into config.
- **Reserved-field rejection**: non-`raw` compression, `encrypt: true`, `versionOf`, custom `retentionPolicy` callbacks and `list.meta` filters fail with `ROOST-E-FILES-002` until implemented — never silently ignore a filter or fake support.
