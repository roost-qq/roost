---
id: CONV-OBSERVABILITY-EN
title: Error model, observability and fault-tracing conventions
lang: en
type: convention
status: active
updated: 2027-01-02
tags: [convention, errors, observability, tracing, diagnostics]
summary: Roost error classification and redaction, correlation identifiers, operation logs and reliable event delivery, structured logging/metrics, fault diagnosis and the boundary between current and pending capabilities.
translationOf: CONV-OBSERVABILITY
related: [CONV-OBSERVABILITY, CONV-RUNTIME-EN, CONV-BOUNDARIES-EN, R-009]
---

# Error model, observability and fault-tracing conventions

This convention defines how a runtime failure should **accurately state what happened, what was affected and whether it can be retried**, and how one call can be traced from entry to side effect. Security boundaries are in [Boundary and security defaults](./boundaries.en.md); runtime flow is in [Runtime lifecycle and stable-operation conventions](./runtime-lifecycle.en.md).

## 1. Goals and bottom line

- Errors must be readable, classifiable and correlatable without leaking: no secrets, auth headers, message bodies, tool arguments/results, file contents, raw signed URL query parameters or private user identifiers.
- Privacy beats diagnostic detail: when more context is needed, return stable error codes, stages and operation IDs; privileged diagnostic entry points fetch evidence on demand instead of echoing raw content in error messages.
- **Unknown effect is not "not executed"**: once an external call (sending a message, upload, tool write, download commit) may have happened, cancellation, timeout or disconnect must never rewrite it as "did not happen"; verifiable facts and operation identity must be preserved.
- Every cancellation, wait, retry and cleanup is bounded; cleanup failure must not mask the primary error.

## 2. Error model

### 2.1 Unified fault structure (target convention)

Cross-module/external errors project to:

| Field | Meaning |
|---|---|
| `code` | Stable error code per domain (e.g. `ROOST-E-FILES-001..010`, `adapter-qq-official:*`; same semantics keep the same code) |
| `stage` | Failure stage (e.g. `admit`, `context`, `model`, `tool`, `send`, `verify`, `commit`, `cleanup`) |
| `effect` | Side-effect state: `none` (definitely not executed), `confirmed` (definitely executed), `unknown` (may have happened; must be reconciled) |
| `retryable` | Whether automatic/manual retry is allowed (security denials and unknown outcomes are not blindly retried) |
| `traceId` / `operationId` | Correlation identifiers (see §3) |
| `message` | Fixed or redacted readable summary (never echoes raw values or nested cause text) |

- Domain error classes (such as filestore errors) keep existing codes and fixed messages; cross-boundary decisions use `code` and structural checks, not `instanceof` that breaks across duplicate bundles or processes.
- Underlying exceptions (`cause`, response bodies, `statusText`, stream errors, callback errors) must pass through the unified redacted summary before entering logs or error messages; even when an original error object is preserved for callers, sensitive text must not be joined into outer summaries (multi-error aggregation uses a fixed summary plus the original error set).
- Error semantics stay consistent: validation failure, permission denial, unsupported capability, rate-limit/retry exhaustion, timeout, cancellation, storage failure and unknown outcome are expressed distinctly; permission denial is never mapped to "fall back to another implementation".

### 2.2 Receipts and partial success

Delivery/output operations use per-part facts instead of one success boolean:

- Each part records `{ intentId, partIndex, attempt, sinkId, outcome, degraded, externalId?, failure? }`.
- `outcome` distinguishes `confirmed`, `not-sent` and `unknown` (must be reconciled); `degraded` is recorded separately from "delivered" and degradation never masquerades as normal delivery.
- Overall result: success only when all parts are confirmed; confirmed parts with remaining unsent parts are `partial`; any unknown part takes precedence as `unknown` while keeping the confirmed set.
- Only after the whole turn is fully confirmed is successful session history written; failed/partial/unknown outcomes keep minimal execution facts (see §3.3) and never record undelivered text.

## 3. Correlation and fault tracing

### 3.1 Correlation context

A call from ingress to side effect carries structured context:

- `traceId`: stable identifier for one end-to-end call (ingress message/request/task);
- `operationId`: stable identifier for one retryable/reconcilable operation (turn, send, tool call, file ingest, download task); retries reuse the ID and record `attempt`;
- auxiliary identities: `scopeId` (data visibility), `messageId` (platform event), `turnId`, `eventId` (event deduplication), `causationId` (causal upstream event);
- invocation wrapper carries `deadlineMs`, `AbortSignal` and `grant` (restricted capability handle); cross-process calls pass remaining budget, not absolute time.

Identity separation: source/routing decides the reply entry; context policy decides readable data; the authorized subject decides permitted actions; operation identity decides retry and reconciliation. One must never stand in for another.

### 3.2 Event envelope and reliable delivery

- Reliable state changes are written in a transaction outbox and dispatched; consumers deduplicate by `(consumerId, eventId)`, with business deduplication keyed by `operationId`. The envelope carries at least `eventId`, `schemaVersion`, `sourceId`, `correlationId`, `causationId?`, `operationId`, `scopeId`, `occurredAtMs`, `sequence?`, `provenance` (external/derived/internal), `replay` and `payload`.
- Replays (`replay=true`) update projections only and must not send messages, invoke tools or produce external side effects again.
- Synchronous `emit` may serve lightweight notifications, but listener exceptions must be isolated and it must not be treated as proof of critical business completion. During migration, old and new events (such as `message.received` and a future input envelope) share one input and a single execution right; double triggering is forbidden.
- Existing events keep compatibility (e.g. `message.delivered` keeps its whole-turn success semantics); per-part facts and commit events are expressed separately without changing old meanings.

### 3.3 Operation log and checkpoints

Operations that survive restarts/retries/manual reconciliation (turn, send parts, tool steps, downloads/uploads, file ingest) record checkpoints:

`planned → dispatching → confirmed | unknown | not-sent → committed`

- Before an external call, write the intent and operation ID (request digest); after the call, write the receipt or restricted result reference (such as `FileRef`) in the same transaction; initial insert requires no existing record, and conditional updates advance states atomically.
- On restart, a `dispatching` record is treated as `unknown`; automatic recovery is allowed only when the peer supports idempotency or queries; after cancellation a restricted finalizer records what actually happened.
- File ingest and reference retention must close the cleanup window between `put` and `retain` (same-transaction ingest+retain or a short creation lease).

## 4. Logs and metrics

- Logs use structured safe fields: event name, stage, correlation IDs, duration, counts, error code/redacted summary, state; no bodies, arguments/results, secrets, raw URL queries, file contents or high-cardinality labels.
- Module logs go through the safe logging wrapper (redaction, control-character handling, length limits); secret sets are not global state and are passed explicitly by callers.
- Metrics cover: triggers and ignore reasons, model calls/errors, session errors, tool rounds/calls/errors, delivery part success/failure/unknown, queue backlog, cancellation convergence time, unknown-result counts and pending commits; labels are low-cardinality.
- Redaction applies equally to streaming errors, callback exceptions and background consumers, not only the synchronous main path.

## 5. Diagnostic entry points and localisation

- `roost doctor --json` checks environment and host capabilities (machine-readable); `roost audit --tests --json` audits scenarios and command catalog; WebUI/server status endpoints return redacted configuration and runtime summaries.
- Logs/metrics/events locate failures by correlation: `traceId`/`operationId`/`eventId`/`scopeId` link ingress, model, tools, files, delivery and commits; failure receipts and operation logs answer "was it sent / was it stored / does it need reconciliation".
- Storage provides integrity evidence: `files.store` hash verification/quarantine, `verify`, reference counts; message archive retention and full-text index consistency; gallery schema/privacy migration and counters; failures never break data self-consistency.
- Diagnostic output obeys the same redaction and permission boundaries; troubleshooting never loosens them.

## 6. Current implementation and pending boundaries

Available today: domain error codes and fixed messages (such as `ROOST-E-FILES-001..010`), redacted error summaries and safe logging, classified/retried/redacted model-provider errors, agent metrics and structured log fields, `message.received`/`message.delivered` events, delivered semantic-text recording, attachment/file validation and quarantine, fail-closed configuration validation, `doctor`/`audit`/status summaries, and scenario/automated gates.

Pending (in priority order):
1. End-to-end `traceId`/`operationId` context and unified `Fault` projection (cross-module localisation currently relies on messageId/scopeId/time).
2. Per-part receipts (`partial`/`unknown`/separate degradation) and separate records for "delivered" vs "session committed" (old whole-turn semantics preserved for compatibility).
3. Durable operation log, transactional outbox, event envelope and safe replay/dead-letter handling (synchronous `emit` listener exceptions can currently block later listeners; async subscriber failures are logged without automatic replay).
4. Richer diagnostics: recent failures/trace lookup, per-stage durations, queue backlog, cancellation convergence and unknown-result counts; cross-process/multi-host (Node/DSH/Android) trace aggregation.
5. Shared infrastructure for event/database migrations and atomic ingest/retain helpers (ingest-and-retain or short lease).

## 7. Test and acceptance requirements

- Fault injection: storage read/write/permission/quota failures, missing services, timeouts, cancellation, stream errors, callback exceptions, listener exceptions, plan/rollback failures, restart recovery.
- Redaction negatives: place sentinel markers in error messages, cause chains, response bodies/`statusText`, stream errors, callback exceptions, logs and metrics; assert none are visible.
- Outcome semantics: partial sends, unknown results and already-emitted actions after cancellation must never be reported as not executed or successful; replays must not re-trigger side effects; history records only confirmed visible content.
- Diagnostic usability: use correlation IDs to locate entry → stage → operation record → storage evidence, and verify unauthorized lookups are denied.
