---
id: ADR-0008-EN
title: ADR-0008 Kernel service lifecycle and visibility (two-phase publication and commit generations)
lang: en
type: adr
status: active
updated: 2027-01-02
tags: [adr, kernel, lifecycle, services, visibility, generation]
summary: Defines two-phase (staging-commit) publication of kernel services, install-transaction staging visibility, commit generations, batch failure-propagation boundaries, an explicit drop policy for pre-commit events, and declarative dependency-cycle rejection; fixes K1 (consumers activating while the provider is still LOADING) while preserving existing batch-rollback semantics.
related: [ADR-0008, ADR-0001-EN, CONV-RUNTIME-EN, R-006-EN, R-007-EN, R-009-EN]
translationOf: ADR-0008
---

# ADR-0008 Kernel service lifecycle and visibility (two-phase publication and commit generations)

This decision implements §3 ("publication is committed publication") of the [runtime lifecycle convention](../conventions/runtime-lifecycle.en.md) and [R-007 atomic module lifecycle](../../rules/R-007-atomic-module-lifecycle.en.md), and fixes observation K1 from the 2027-01-01 architecture review: while a provider was still `LOADING`, consumers waiting on its service were already activated to `ACTIVE`; when the provider later failed and rolled back, consumers kept holding and invoking a stale object.

## Background

Before this decision, the kernel's `provide` wrote directly into the shared registry and woke waiters immediately. When an async provider supplied services during `LOADING`, waiting consumers finished their synchronous installation and became `ACTIVE`; a later provider failure removed the service while activated consumers kept running, creating dangling dependencies. This blocked dynamic load/unload and the single-value kernel plus domain-manager direction (review Q1), which depends on correct visibility.

## Decision

### 1. Two-phase publication

Module installation is split into staging and commit:

1. **Staging**: while a fiber's `apply` runs (sync or async), `provide`/`on` registrations go into the fiber's install transaction (Txn), carrying the 048 registration tokens. Staged entries are visible only through the transaction chain (self → parent → … → generation root) via `get`/`has`/`emit`; external contexts do not see them. External `get`/`has` and `inject` waiters depend only on committed entries.
2. **Commit**: when a fiber's `apply` succeeds and it is the generation root, the kernel publishes the root's and all settled members' staged services and listeners in one synchronous step, in activation order, and only then activates newly satisfied waiters; after full success all published fibers become `ACTIVE` and their `ready` resolves. Any commit failure rolls the generation back atomically: published entries are revoked in reverse via registration tokens, unsettled `ready` promises reject with the failure, and the error propagates to the commit initiator.

### 2. Commit generations

Each commit publishes one generation: the root transaction and all its gated members (fibers started because of staged services while the root was uncommitted, presented as `LOADING`) publish together in activation order; published service entries record a generation number (internal bookkeeping for future evolution). Members whose `apply` has not settled when the root commits detach, become their own generation roots, and commit independently later. This decision only guarantees correct visibility after commit, rollback and unload; hot replacement and full old-generation isolation are out of scope.

### 3. Batches and failure propagation

One synchronous activation cascade (drain) is a preparation batch: fibers started within it live and die together. If any member fails synchronously, started sibling consumers and queued satisfied siblings are revoked in reverse order and the error propagates to the batch initiator (the `provide` call site, `plugin()`, or the commit completion callback). Existing compatibility semantics are preserved:

- "A waiting consumer's synchronous failure rolls back the provider" (`kernel.test.mjs` L412): the consumer's synchronous failure is thrown into the provider's `apply` at the `provide` call site, and the provider rolls back its staged services along with itself.
- Async cross-batch failures revoke only the failing fiber: an async `apply` rejection rolls back that fiber and its uncommitted generation members (their `ready` rejects promptly with the root error), and never retroactively revokes unrelated already-committed instances.

### 4. Unready events and input semantics

Staged listeners are never exposed externally before commit. External events arriving before commit use an explicit drop policy: `emit` only delivers to committed listeners; staged listeners neither receive nor buffer pre-commit events (the buffer limit is zero, so memory growth is unbounded nowhere, per R-009), and they are not replayed after commit. `emit` inside a transaction chain reaches staged listeners on that chain (delivery order: committed listeners first, then staged listeners outermost-to-innermost along the chain). Dropping was chosen over buffering because adapter messages arriving before module readiness are a normal startup window; buffering would disguise "not ready" as "accepted". Modules that need pre-ready input should consume their input source inside `apply`.

### 5. Dependency declaration and cycle rejection

`inject` declares hard dependencies; same-batch and parent/child dependencies never wait on each other's `ready`. A child depending on the parent's uncommitted services joins the parent's preparation batch (committing with that generation), or, when registered externally, waits in `PENDING` until the parent commits. `ModuleDefinition` gains an optional `provides?: string[]` declaration; when declared, the kernel rejects self-dependencies (intersection of `inject` and `provides`) and hard dependency cycles among pending modules at load time with a readable error (`dependency cycle detected: a -> b -> a`). Modules without `provides` are not statically checked (existing modules need no changes); their dependencies only flow forward along activation and cannot form a runtime cycle.

### 6. Relation to unload and registration tokens

048 semantics are preserved: single-flight unload, one failing cleanup does not stop the others and errors aggregate, service and listener deregistration bound to registration tokens and idempotent. Only committed services are externally observable; after failure, rollback or unload, old-generation services can no longer be newly acquired. A gated member disposed individually before the generation commits is removed from the generation, its staged entries are discarded with the unload, and the generation commit skips it. Disposing during an async `apply` still rejects `ready` and discards staging along the existing path.

### 7. Public interface compatibility

`Context`/`Fiber` public method signatures, the public `FiberState` values and the `ready` unhandled-rejection protection are unchanged; gated waiters present as the existing `LOADING` value and no public state is added. The kernel keeps zero runtime dependencies and no `node:*` imports. Internally added install transactions, activation frames and generation bookkeeping are not exposed.

## Precedent reference (Cordis)

The Cordis/Koishi plugin lifecycle is semantically isomorphic to this decision (material reviewed 2027-01-02, sources: koishi.chat/guide/plugin/service, cordis.moe lifecycle docs and the Cordis core spec v0.6): waiters stay `PENDING` until `inject` is satisfied, effect-style registrations are revoked in reverse on unload, services become visible to dependents only once ready, same-name provider conflicts are rejected, and hot replacement follows "unload old plugin → load new code → new apply". Roost **borrows the two-phase and visibility semantics as a design precedent only** and introduces neither Cordis nor any new dependency; the differences (Roost unloads disposers in reverse order and aggregates errors, and performs no automatic re-assembly) are covered in sections 4 and 6.

## Future evolution

The generation numbering and token-bound deregistration of this decision are the bookkeeping foundation for the following evolution items; each is a separate future ADR/task and out of scope here:

| Evolution item | Content | Trigger condition |
|---|---|---|
| Dynamic replacement / hot swap | Drain the old instance (reject new calls) → publish the new generation → cascaded re-activation of dependents; existing call semantics unchanged | When real needs appear: long-lived process hot updates, multi-provider failover, multi-tenant dynamic start/stop |
| Generation isolation | During a replacement window, old-generation objects are invisible to new acquisitions and in-flight references are narrowed | Same as above, plus a negative test matrix for drain/lease semantics |
| Bounded unload and dependents-before-provider order | Unload wait deadlines, dependents unload before their provider, give up and report unfinished parties when cleanup does not return | Real cases of unload hangs / leaked instances, or when dynamic replacement is chartered |
| Multi-provider scopes (isolate/gate-style mechanics) | Same-name multi-implementation coexistence and availability predicates | When multi-tenant / multi-provider coexistence outgrows the namespace-service + manager pattern (review Q1 deferred this) |

Why hot swap is not done now (see task note `NOTES-cordis-hotswap.md`, 2027-01-02): 0.x has no real hot-update need and explicit "uninstall → install" already covers configuration changes; under the single-value service model the drain/in-flight/state-migration semantics of swapping providers are undefined, and without lease and generation design this would introduce silent data-consistency errors; it conflicts with "small kernel, zero dependencies, deterministic assembly" and the current roadmap. Existing alternatives: multi-implementation coexistence via namespace services + managers; 048's single-flight/tokens/aggregated cleanup keep explicit unload/install reversible and testable.

## Impact

- All modules that rely on `inject`, service commit timing or event listeners (agent-command, messages-builtin, sticker-gallery, storage-sqlite, session-builtin, runtime, test-kit, adapters) move from "visible at provide time" to "visible at commit time"; consumers of async providers activate at the provider's commit point, which is strictly safer and never exposes stale objects early.
- Module authors should know: events emitted via external contexts during `apply` do not reach their own staged listeners or other uncommitted listeners; declare `provides`/`inject` when cross-module ordering guarantees are needed.
