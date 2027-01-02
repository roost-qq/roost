---
id: CONV-RUNTIME-EN
title: Runtime lifecycle and stable-operation conventions
lang: en
type: convention
status: active
updated: 2027-01-02
tags: [convention, runtime, kernel, lifecycle, modules, contracts]
summary: Roost startup assembly, module lifecycle, message and agent execution pipeline, data ownership, budget splitting, shared-library extraction and stable-operation invariants; a quick guide for contributors and automated tools.
translationOf: CONV-RUNTIME
related: [CONV-RUNTIME, CONV-BOUNDARIES-EN, CONV-OBSERVABILITY-EN, ADR-0001, ADR-0007]
---

# Runtime lifecycle and stable-operation conventions

This convention describes the full runtime path from startup to one message, module and contract boundaries, and the invariants that keep many features ordered and stable. Security defaults are in [Boundary and security defaults](./boundaries.en.md); errors and diagnostics are in [Observability and error conventions](./observability-errors.en.md); product direction is in the [product plan v1.6](../plan/product-plan-v1.6.en.md).

## 1. Design principles

- **Small kernel, single-value services**: the kernel owns module lifecycle, dependency injection and the event bus; one committed instance per service name at a time. Multiple interchangeable implementations (tools, media backends, download backends, senders) use domain managers or namespaced services (such as `downloads.<id>@1`, `tools.<domain>@1`) plus shared selection rules; do not put multi-value sets into the kernel.
- **Modules own domains, libraries own pure transforms**: modules provide lifecycle-managed services via `ctx.provide`; L1 libraries provide stateless, injectable, zero-dependency transforms and validators (see §7).
- **Single contract entry**: cross-module types and service contracts are imported from `@roost/sdk`; large contract families may be split into `@roost/contracts-*` leaf packages and re-exported by the SDK for compatibility (leaf packages have zero dependencies and never depend on the SDK or modules).
- **Platform capabilities via host**: except allowlisted packages, no direct `node:*` imports; files, network, clock, UUID, hashing and SQL go through `host@1`; business modules never write storage directly or bypass `files.store@1`.
- **Ownership and evolution**: core data (files, sessions, archive, gallery, task state) is owned by its module with its tables and lifecycle; cross-module interaction uses public contracts and opaque references such as `FileRef`.

## 2. Startup and assembly

1. Entrypoints (`run`/`serve`/`chat`/`sandbox`) read and validate configuration; unknown, missing or invalid configuration fails closed with readable errors that never echo secrets.
2. The host runtime is created (`host-node`: `dataDir`, SQLite, text/binary file capabilities, `fetch`, clock, UUID, SHA-256, plus the content-addressed file backend).
3. The kernel mounts modules in dependency order:
   `host@1 → storage-sqlite → files.store@1 (filestore) → session@1 → messages@1 (optional) → ai.chat@1 → agent@1 (agent-command) → stickers.gallery@1 (optional) → adapters (QQ official, local, WebUI/sandbox)`.
   Future extensions (download manager and backends, tool providers, media output) are inserted where dependencies require; managers may discover backends lazily.
4. Each plugin runs `apply` once its dependencies are satisfied; failure rolls back in reverse order and cleans registered services, listeners and timers. The runtime reports readiness or starts listening only after all modules and adapters are ready.
5. Disabled optional modules are not mounted, create no tables and register no listeners; a module with a missing required service refuses to start with a readable error.

## 3. Module lifecycle and service visibility

- States: `PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED`.
- **Publish on commit**: services and listeners registered during `apply` stay staged; only after successful activation are they visible externally and are waiting dependents woken. If `apply` fails, all staged entries are discarded and waiters are never activated with stale objects.
- **Batches and failure propagation**: a synchronous activation failure inside one preparation batch rolls back that batch (including sibling consumers started in it); an asynchronous failure in another batch revokes only itself and never retroactively revokes unrelated committed instances. Hard dependency cycles are rejected explicitly; modules must not wait on each other to become ready.
- **Registration ownership**: service and listener teardown is bound to the registration instance/token; after re-registering a same-named service or same-function listener, an old disposer must not affect the new registration.
- **Idempotent unload**: concurrent or repeated unloads of one instance share one cleanup; one failing disposer must not interrupt the rest, and services, listeners, parent/child links and the instance must still be removed. Errors are collected and aggregated without amplifying sensitive data.
- **Inputs before readiness**: listeners are not exposed before commit; early events follow an explicit bounded-buffer or explicit-reject policy and never grow without bound.
- Full rules are in `rules/R-007-atomic-module-lifecycle.md`.

## 4. Message and agent execution pipeline

1. **Inbound normalization**: adapters validate source and normalize platform events into a unified `Message` (`id/platform/botId/channel/sender/segments/timestamp/attachments`), then emit `message.received`.
2. **Isolated event consumers**: the archive (`messages@1`) and sticker gallery (`stickers.gallery@1`) subscribe independently; consumer failures are logged and isolated without blocking the main message path.
3. **Trigger and admission**: `agent@1` filters by source/bot account and checks owner/admin/allow/deny/group switches; commands (`/help`, `/reset`, etc.) execute directly, otherwise trigger rules start a conversation turn.
4. **Turn execution**:
   - Serialize per `scopeId` to avoid out-of-order concurrent writes; queue and concurrency are bounded.
   - Read the session window and current user message, attach platform-neutral source context (configurable/closable template with sanitized, length-limited fields).
   - Resolve current-turn attachments: allowlisted source, bounded size/timeout, magic-byte/format checks; images become multimodal parts, text is wrapped as untrusted data, history keeps text placeholders.
   - Call `ai.chat@1` (optional streaming, timeout/cancel/classified retries/redacted errors).
   - Downgrade/split/truncate output and send through the **source adapter** (group passive replies respect window and quota; explicit and automatic replies share the quota).
   - Only after actual delivery succeeds is the session history written (user input and final visible reply) and `message.delivered` emitted; failed or undelivered turns never write history or emit success.
5. **Delivery facts**: current send results carry the actually delivered semantic text; archive and session records must match what was visible. Per-part receipts and partial/unknown outcomes are defined in [Observability and error conventions](./observability-errors.en.md).

## 5. Data plane and persistence

- `files.store@1` (`files.store`): content-addressed CAS, SQLite metadata, reference counting (`retain/release`), per-kind TTL/quota, quarantine/blocklist, streaming I/O, hash verification and export/import; media is always referenced by opaque `FileRef`, and modules never build long-lived file stores. Scoped handles may only narrow permissions and never change owner or cross-owner references.
- `session@1`: model context window isolated by `scopeId`; `messages@1`: full chat archive + full-text search + attachment `FileRef` metadata; `stickers.gallery@1`: optional gallery index; later modules (downloads/tasks) keep their own tables and follow the same migration/isolation rules.
- Modules sharing one SQLite file use separate migration records; writes use short transactions and never wait on model/network streams inside SQLite transactions; retention/quota pruning uses the trusted host clock.
- Shared file references must have explicit ownership and release paths; a failed live-stream verification quarantines instead of publishing bad content.

## 6. Stable-operation invariants

- Configuration and unsupported fields fail closed; security control failures deny by default.
- Every external call, wait, retry and cleanup is bounded by timeout or cancellation; cancellation creates no new side effects and an already-emitted external action is never rewritten as "not executed".
- One source input triggers exactly one logical execution; duplicate events, replays or migration observers never re-trigger side effects.
- Logs, errors, metrics, events and named mount points never contain secrets, auth headers, message bodies, tool arguments/results or raw private platform identifiers; redaction covers error cause chains, stream errors and callbacks.
- Module failures are reversible; unload/shutdown is idempotent and bounded with no leaked listeners, timers, handles or temp files.
- The runtime path and architecture rules are continuously verified by unit tests, scenarios, gates, `build:lite`, CodeScene and coverage checks.

## 7. Extension and shared-capability extraction

- **Order of judgment**: first check existing module responsibilities; cross-module needs extend contracts; extract to an L1 library only when the capability is stateless, platform-independent, injectable and duplicated. Provisional library boundaries: media/byte detection, dimensions, strict base64 and display filename sanitization belong to a media core library; redaction, truncation, safe error summaries and safe logging belong to a text-safety library; URL/redirect/timeout/limit/restricted-fetch policy belongs to an HTTP safety library (actual network and DNS connections are performed by host capabilities).
- **Admission**: at least two real consumers, or a high security invariant/budget pressure with a stable boundary; never abstract speculative future needs; never keep two parallel implementations (after migration, consumers delete local copies or keep only controlled re-exports).
- **New library requirements**: zero external dependencies, L1 with no `node:*`, no global singletons, named exports, SPDX headers, paired tests and coverage, and within budget (libraries default ≤2000 lines / 12 files / 30 exports; base packages ≤1200 lines). New modules need a manifest, paired READMEs and an updated `docs/CODEMAP.md`.
- **Headroom**: interfaces stay evolvable (capability negotiation, optional fields, explicit unsupported rejection) without hard-coding a single platform/modality/interaction path; do not pile unrequested implementations behind "reserved" hooks.

## 8. Budgets and splitting

- Package budgets are enforced by `pnpm check:gates`: base packages ≤1200 lines, others ≤2000; ≤12 files, `index.ts` exports ≤30, single file ≤800 lines. The manifest `budget` may only tighten; the frozen baseline (`scripts/budget-baseline.json`) is compared per package and per dimension against the protected target branch baseline — clearing it, deleting dimensions or raising both manifest and baseline together is rejected.
- When over budget, the only correct direction is splitting: move behavior into a new module/package, extract a shared L1 library, split a contract family into `@roost/contracts-*` re-exported by the SDK, or refactor with equal size. Never loosen budgets or delete safety checks/tests to make room.
- New capabilities belong in a responsibility-matching new module or library; before editing near-limit packages (`filestore`, `messages-builtin`, `agent-command`) plan line reclamation or splitting first.
- Discovered reusable logic outside the current change scope is recorded in a follow-up ledger (duplicate locations, proposed home, estimated savings and migration scope) and scheduled by maintainers; never make unauthorized edits outside the change surface or leave two implementations.

## 9. Platform and native extensions

- Modules and libraries default to TypeScript; only planned CPU hotspots (audio/video codecs, vector retrieval/tokenization and model inference, large-text parsing) are evaluated for Node-API, WASM or separate processes inside L2 domain modules, and only after quantified proof (high hotspot CPU share, TypeScript optimization exhausted, end-to-end net benefit); no generic process pool is pre-built and restricted source code is never copied.
- Native artifacts are versioned separately with platform/ABI/source/signature/dependency/license records; default `lite-cli` ships no toolchain, performs no install and requires no online download; authentication, quotas, redaction and file ingestion remain on the TypeScript side.
