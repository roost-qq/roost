---
id: PM-0002-EN
title: PM-0002 first-review P1 issues postmortem
lang: en
type: postmortem
status: active
updated: 2026-12-30
tags: [postmortem, security, boundaries, review]
summary: Registers the five P1 issues from the 2026-12-30 first review (cross-platform misrouting, silently ignored policy, stringly-typed identity, fail-open group switch, partial-install listener leak), their seven-step closure and rules R-006–R-009.
related: [PM-0002]
translationOf: PM-0002
---
<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0002 First-review P1 issues postmortem

## Overview

Following the Roost product plan §2.26 (Issue closure and self-iteration) and the rule-catalog process, this postmortem registers the five P1 security issues confirmed by the first review (2026-12-30, the `PM-0002` review record), together with the cross-module broader scan and mechanism fixes. The corresponding fixes are delivered by subsequent security-fix batches (P1 security fixes and provider boundary fixes); this postmortem registers root causes, rules and mechanisms only and does not replace the fix tasks.

| No. | Issue (PR) | Minimal reproduction | Root-cause category | Rules | Status |
|---|---|---|---|---|---|
| 1 | Other platform/bot messages forwarded to QQ with shared context (#14) | Echo module subscribes to all `message.received` and always uses `adapter.qq-official@1` | `cross-tenant-origin` | R-008 | fixing (020) |
| 2 | Explicit `group: per-member/hybrid` still shares group history (#22) | `resolveScopeId` does not validate `group`/`memoryScope`/`threadInherit` and returns the same group scope | `config-unvalidated` | R-006 | fixing (020) |
| 3 | `platform:id` admin spoofed by another platform's raw id equal to it (#24) | `matchesIdentity` compares `platform:id` entries against any platform's `target.id` | `stringly-keyed-identity` | R-006 | fixing (020) |
| 4 | Failed group-off persist reports success and read errors fail open (#24) | Fake kv `set`/`get` errors are swallowed and `isEnabled` falls back to default true | `fail-open-control` | R-006 | fixing (020) |
| 5 | Failed second install leaves a listener that bypasses the blacklist (#24) | A second `ctx.plugin(agentCommandModule)` throws but the listener stays registered | `partial-apply-no-rollback` | R-007 | fixing (020; kernel mechanism separate) |

## 1. Symptom and reproduction

All five issues were reproduced in isolation by the review and confirmed against main `2e2b581` source by the acceptor (details in the first-review record). Provider findings #23/#25 (redaction, cancellation, `extra`/baseUrl, unbounded `reader.cancel` on `[DONE]`) and the remaining #18/#24 P2 items (concurrent passive replies, cross-bot routing, failed turns polluting history, error logs leaking message bodies) share the same root-cause categories and are scheduled in subsequent batches.

## 2. Root cause analysis (5 Whys)

- **Common direct cause**: boundary code assumed a single platform, single tenant, happy path and developer convenience — fixed adapter service names, loose string identity matching, catch-and-default fallbacks, and subscribing before registering.
- **Mechanism causes**:
  1. `Kernel.startFiber` does not run disposers registered via `provide`/`on` when `apply` throws, so partial installs cannot roll back automatically.
  2. No shared identity parser, key encoding/escaping or config-validation helper exists in the SDK; `matchesIdentity`, the group-switch key and `scopeId` each hand-roll string concatenation/parsing without separator-collision tests.
  3. `ScopePolicy` types include future fields while the resolver ignores unimplemented values, giving a false impression of support.
  4. The group switch shares one catch/fallback path for security control and developer convenience (in-memory fallback) with no fail-closed state machine.
  5. No unified redaction or cancellation facility: secret sources and error surfaces are not enumerated, and async boundaries (per SSE event, retry sleep, `reader.cancel` cleanup) are not required to be cancellable or bounded.
- **Process causes**: task briefs said "keep future extension points", "fall back to memory when storage is absent" and "support `platform:id` and plain ids" without specifying parsing grammar, explicit rejection of unsupported settings, security failure semantics, rollback or cancellation rules; acceptance focused on coverage (patch ≥85%), happy-path tests and limited mutation checks, with no independent adversarial review or cross-tenant/fault-injection matrix; rule R-003's scenario gate remained "pending" and R-004 stayed open since 001 — registration without enforcement; CodeScene/Codecov do not check security semantics; single-model self-implementation and self-reporting shared assumptions.
- **Impact**: origin filtering in every event-driven module, every stringly-typed key/identity construction, every config fallback and partial-install path, and every secret/cancellation boundary; the review's P2 list belongs to the same categories.

## 3. Broader scan

| Mechanism defect | Found in this review | Continue scanning |
|---|---|---|
| String concatenation used as structural keys | `matchesIdentity`, group-switch key (colon collision), `scopeId` (U+001F collision), shared-database `user_version` | All `:${`, `split(":")`, `join(SEPARATOR)`, Map keys, migration identifiers |
| Unsupported config silently ignored | `ScopePolicy` future fields, custom `sessionService`/`aiService` not activating | All types with future fields (trigger/output/provider/manifest) |
| Degradation means allow | Group-switch read/write errors, echo send failure paths | Catch branches of every permission/security/rate-limit control |
| Partial install without rollback | Second plugin install, `ctx.effect` registration failure (#19), runner factory failure (#14 P2) | Kernel `startFiber` and every module's `apply`/`start` ordering |
| Incomplete redaction/cancellation | statusText/custom headers/cause chain, processing remaining chunk after abort, non-cancellable backoff, unbounded `reader.cancel` | Provider errors/streams/retries/cleanup, agent logs/error replies |
| Boundary input assumptions | `extra` overriding reserved fields, baseUrl trailing `?`/`#`, truncation splitting surrogate pairs, pack prerelease version | All option merging, URL validation, truncation, SemVer parsing |

## 4. Mechanism fixes

1. Kernel: on sync throw or async rejection of `apply`, run the fiber's registered disposers in reverse and mark `DISPOSED` (separate kernel mechanism task).
2. SDK: provide `parseIdentity` (qualified vs plain-id grammar), `encodeKeyComponent`/structural keys, `ScopePolicy` validation and a unified redaction helper; migrate modules with collision/spoofing tests.
3. Secure defaults: explicitly reject unsupported policies/configs/reserved fields; security controls fail closed; enumerate provider secrets and redact every surface; waits and cleanup must be cancellable or bounded.
4. Test-kit: multi-platform/multi-bot/cross-tenant fixtures and fault-injection helpers (throwing kv, never-resolving streams/cancel/sleep, duplicate install, partial apply failure); reject empty assertions in the runner (#10 P2); land `roost audit --tests` as a required CI gate (R-003).
5. Task/acceptance templates (maintained with the review process): mandatory threat model, negative matrix, open-rules check and independent adversarial probes (see §5).

## 5. Recurrence prevention

- New rules: `R-006-fail-closed-boundaries`, `R-007-atomic-module-lifecycle`, `R-008-cross-tenant-origin-isolation`, `R-009-redaction-and-bounded-async` (zh/en pairs, sourced from PM-0002).
- Convention: `docs/conventions/boundaries.md` (zh/en pair) summarising identity/keys, explicit rejection, fail-closed, rollback, redaction, cancellation and the negative-test checklist.
- Templates: task-brief and acceptance-checklist templates are maintained with the review process; the acceptor SOP is updated accordingly.
- Review recommendation adopted: no multi-platform/multi-bot shared-context deployment or member-isolation-dependent deployment before P1 fixes and negative tests merge; no real-device/product acceptance for `host-dsh`/`host-android` before their P2 fixes.
- R-003 updated: scenarios must include cross-tenant, fault-injection and cross-module interaction cases, and `roost audit --tests` must be wired into `check:gates`; R-004 face passthrough is scheduled.

## 6. Verification

- Fix verification: 020/021 add failing reproductions before fixing; mechanism fixes (kernel rollback, SDK helpers, test-kit fixtures, `audit --tests`) are accepted with mutation checks proving the old defect is rejected.
- Gate verification: new rules/postmortem pass `check:gates` (spdx/lines/docs/module-size/docs-index); automation gates enter CI once implemented.

## 7. Metrics

- Root-cause distribution (5 P1): `cross-tenant-origin` 1, `config-unvalidated` 1, `stringly-keyed-identity` 1, `fail-open-control` 1, `partial-apply-no-rollback` 1; process attribution `governance-gap` (missing negative matrix and scenario gate).
- Recurrence: repeated categories trigger mechanism-level postmortems; three or more escalate to an architectural/process RFC. Fix duration and recurrence counts are filled in after fix acceptance.
