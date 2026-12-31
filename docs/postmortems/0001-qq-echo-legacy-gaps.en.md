---
id: PM-0001-EN
title: PM-0001 QQ Official echo legacy gaps postmortem
lang: en
type: postmortem
status: active
updated: 2026-12-30
tags: [postmortem, qq-official, testing]
summary: Records three legacy gaps found in the first delivery round and real-device validation—QQ face markup passthrough, unverified group @ echo, and missing gateway fault-injection coverage—and their closure plan.
related: [PM-0001]
translationOf: PM-0001
---
<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0001 QQ Official echo legacy gaps postmortem

## Overview

Following the Roost product plan §2.26 (Issue closure and self-iteration), this postmortem registers three legacy gaps confirmed during the acceptance and real-device validation of task 001 (`adapter-qq-official`) and task 002 (`roost echo`). Each gap is documented through the seven steps: symptom and reproduction, root cause, broader scan, mechanism fix, recurrence prevention, verification, and metrics. This task registers rules and the postmortem only; it makes no changes to code, scripts, CI, or configuration.

| No. | Legacy gap | Root-cause category | Linked rules | Status |
|---|---|---|---|---|
| 1 | QQ face markup arrives as raw `<faceType=...>` text and is echoed verbatim | Missing rendering layer (`platform-markup-passthrough`) | R-004, R-003 | Open |
| 2 | Group @ echo not verified on a real device (private chat passed only) | Real-device coverage gap (`real-device-coverage-gap`) | R-003 | Open |
| 3 | Gateway fault paths lack fault-injection tests | Unit-layer coverage only (`fault-injection-coverage-gap`) | R-003 | Open |

## Gap 1: QQ Official face markup arrives as raw text

### 1. Symptom and reproduction

During real-device private echo validation, messages containing QQ Official stickers arrived as raw text markup, for example `<faceType=4,faceId="",ext="...">`. `normalizeDispatch` in `inbound.ts` turned `content ?? ""` directly into `segments: [{ type: "text", text: content ?? "" }]`; `buildEchoReply` in `packages/cli/src/echo.ts` copied that text segment; `toQQPayload` in `outbound.ts` sent `content` verbatim in the outbound payload, returning the markup string unchanged. Minimal reproduction: send a private message containing a QQ sticker to the test bot and inspect the inbound `content` and outbound request body emitted by `roost echo` for `<faceType=...>` markup.

### 2. Root cause analysis

Causal chain (5 Whys): the sticker was not rendered because the outbound body contained raw face markup; the markup was not converted because the inbound and outbound paths treated `content` as opaque plain text; it was treated as plain text because the adapter had no message rendering and normalization layer; that layer was absent because the initial scope covered text send/receive only and acceptance cases used plain text; acceptance missed the case because no scenario covered rich-text or face markup.

- Direct cause: adapter normalization and echo logic did not parse face markup.
- Mechanism cause: absence of a message rendering layer at the adapter boundary allowed inbound `content` to pass through the entire "inbound normalization → echo construction → outbound payload" chain unchanged.
- Process cause: the definition of done for tasks 001/002 excluded markup scenarios, and real-device validation sampled plain-text private chat only.
- Impact: every text outbound path, including `roost echo` replies and all future modules sending text through `adapter.qq-official@1`.

### 3. Broader scan

Same-mechanism review:

| Inspected item | Finding |
|---|---|
| `normalizeDispatch` in `inbound.ts` | Affected; `content` is mapped to a single text segment without face-markup parsing |
| `toQQPayload` in `outbound.ts` | Affected; outbound `content` has no pre-render normalization |
| `buildEchoReply` in `packages/cli/src/echo.ts` | Affected; copies the text segment and relies on upstream normalization |
| Rich-media and emoji fields on other platforms | Must be checked against the same mechanism; normalization belongs at the adapter boundary, not in individual application paths |

Reviewed with no impact: `channel` and `sender` normalization for group/private messages, token acquisition and redaction, capability descriptor structure, and HTTP error-code formatting.

### 4. Mechanism fix

Introduce a unified face-markup parser and message rendering layer at the adapter boundary: inbound normalization converts `<faceType=...>` into a structured segment or canonical text, and every outbound path converts or strips markup before constructing `content`. Per-path patches in business logic are prohibited. The fix is scheduled for task 006 and follow-up work; this task registers the rule and postmortem only.

### 5. Recurrence prevention

- Rule `R-004-qq-face-text`: prohibits passing raw inbound face markup to outbound content and requires unified handling before rendering and sending.
- Rule `R-003-scenario-coverage`: requires five-category scenario YAML; face markup is a mandatory input for boundary and module-interaction scenarios.
- Scenario coverage (task 006): add inbound normalization and outbound `content` assertions for face markup, plus a real-device echo smoke item.

### 6. Verification

- Scenario level: feed an inbound event containing `<faceType=4,faceId="",ext="...">`, assert the normalized representation and that the outbound payload contains no unprocessed raw markup; execute red-to-green.
- Real-device level: send a private message with a sticker to the test bot and verify the outbound request body and client presentation.
- Verification records will be filled in after task 006 scenarios and real-device review.

### 7. Metrics

- Problem category: `platform-markup-passthrough`.
- Root-cause type: `rendering-layer-missing`.
- Linked rules: R-004, R-003.
- Recurrence count: 0 (open; to be measured after verification).
- Fix effort: to be recorded after the mechanism fix lands.

## Gap 2: Group @ echo not verified on a real device

### 1. Symptom and reproduction

During the first-delivery acceptance round, private echo passed on a real device (2 inbound events both returned `SENT-OK`), while group @ echo was not executed; only `test/inbound.test.mjs` covered `GROUP_AT_MESSAGE_CREATE` field normalization with synthetic events. Minimal reproduction: mention the test bot in a test group, start a diagnostic instance as the acceptor, and observe whether the gateway receives `GROUP_AT_MESSAGE_CREATE` and sends a request to `/v2/groups/{id}/messages`.

### 2. Root cause analysis

- Direct cause: the test group was not ready, so `GROUP_AT_MESSAGE_CREATE` was never triggered and the real-device path was not exercised.
- Mechanism cause: unit tests used synthetic events; there was no real-device smoke checklist organized by platform event branch and no group scenario YAML, so private-chat success could not cover the group path.
- Process cause: acceptance judged the echo chain usable based on private chat, without treating group @ as an independent mandatory check; validation ① closure was not tied to group @ verification.
- Impact: group @ inbound normalization (`group_openid`, `member_openid`), group outbound routing (`msg_type` and `msg_id` correlation), and `GROUP_AT_MESSAGE_CREATE` intent subscription.

### 3. Broader scan

Same-mechanism review:

| Inspected item | Finding |
|---|---|
| `C2C_MESSAGE_CREATE` private branch | Verified on real device with no impact (2 inbound events `SENT-OK`) |
| `GROUP_AT_MESSAGE_CREATE` group @ branch | Coverage gap; synthetic-event unit test only, real-device check pending |
| Outbound private/group routing | To be verified together with the group @ branch against `/v2/groups/{id}/messages` |
| Other event types and intents | Initial scope supports only the two events above; remaining events are declared unsupported, with no undeclared dependencies |

### 4. Mechanism fix

Establish a real-device smoke checklist and group scenario YAML organized by platform event branch, and require a passing real-device group @ echo as a closure precondition for validation ①. Future platform event branches must extend the same checklist. The fix is scheduled for task 006 and real-device verification; this task registers the gap only.

### 5. Recurrence prevention

- Rule `R-003-scenario-coverage`: the five scenario categories must cover the group @ normal path along with related permission-denied and fault-degradation paths.
- Task 006 scenario YAML: add `GROUP_AT_MESSAGE_CREATE` inbound normalization and group outbound request assertions.
- Real-device smoke checklist: record the test-group @ action, `GROUP_AT_MESSAGE_CREATE` observation, and `/v2/groups/{id}/messages` response check.

### 6. Verification

- Scenario level: replay the group @ scenario in the sandbox and assert `channel.type = "group"`, `sender.id = author.member_openid`, and outbound group routing parameters.
- Real-device level: mention the bot in the test group, inspect diagnostic logs for `GROUP_AT_MESSAGE_CREATE` and an outbound `SENT-OK` response, and close validation ① once verified.

### 7. Metrics

- Problem category: `real-device-coverage-gap`.
- Root-cause type: `environment-and-checklist-missing`.
- Linked rules: R-003.
- Recurrence count: 0 (open; to be measured after verification).
- Fix effort: to be recorded after real-device verification.

## Gap 3: Gateway fault paths lack fault-injection tests

### 1. Symptom and reproduction

`gateway.ts` implements op 10 hello → op 2 identify, op 1 heartbeat at `heartbeat_interval`, backoff reconnection on op 7 / op 9 / socket close, and timer cleanup on `close()`. The 6 tests in `test/gateway.test.mjs` exercise protocol branches with a fake socket and fake timers. Disconnection and reconnection, heartbeat timeout, and duplicate delivery are covered only at the unit level, with no fault-injection layer or scenario-level fault-degradation assertions. Minimal reproduction: inject connection drops, missing heartbeat acks, duplicate `seq` values, or duplicate dispatches and attempt to replay and assert the failure behavior in the scenario runner.

### 2. Root cause analysis

- Direct cause: the test suite stops at the unit layer; protocol-branch assertions do not cover realistic fault sequences.
- Mechanism cause: no injectable fault layer (socket failure, heartbeat loss, duplicate delivery) and no scenario-level `fault-degradation` cases; the contract does not define `seq` and message deduplication semantics.
- Process cause: initial acceptance prioritized protocol parsing and backoff parameters and did not include failure paths in the definition of done.
- Impact: gateway reconnection and session recovery (RESUME and heartbeat-loss reconnection are not yet implemented), upstream message deduplication and idempotency, and all future adapters relying on the gateway.

### 3. Broader scan

Same-mechanism review:

| Inspected item | Finding |
|---|---|
| `gateway.ts` heartbeat and reconnect branches | Unit tested; lacks fault-injection verification for heartbeat timeout and duplicate delivery |
| `access-token.ts` concurrent refresh and 401 retry | Unit tested and probed for redaction; lacks fault-injection scenarios |
| `outbound.ts` HTTP failure and timeout | Has error-return paths; lacks fault-injection scenarios |
| Other platform adapters and message deduplication | Still planned; must include fault-degradation scenarios from the first release |

### 4. Mechanism fix

Plan a fault-injection layer supporting socket drops, missing heartbeat acks, duplicate dispatches, and delayed responses; define session `seq` and message deduplication semantics in the contract and replace unit-only coverage with scenario-level failure assertions. The fix is scheduled alongside tasks 004 / 006 and subsequent fault-injection work; this task registers the gap only.

### 5. Recurrence prevention

- Rule `R-003-scenario-coverage`: fault degradation is one of the five mandatory scenario categories and cannot be substituted by unit tests.
- Fault-injection layer schedule: works with the scenario runner to provide replayable failure sequences and random seeds.
- Task 006 scenario suite: add scenario YAML and `expect` assertions for disconnection/reconnection, heartbeat timeout, and duplicate delivery.

### 6. Verification

- Scenario level: inject disconnection, heartbeat timeout, and duplicate delivery; assert backoff reconnection, convergence of connection state, and absence of duplicate business messages; execute red-to-green.
- Gate level: include fault-degradation scenarios in CI and `roost audit --tests`, and confirm the gate blocks regressions in reconnect or deduplication logic.
- Verification records will be filled in after the fault-injection layer and task 006 scenarios land.

### 7. Metrics

- Problem category: `fault-injection-coverage-gap`.
- Root-cause type: `unit-only-testing`.
- Linked rules: R-003.
- Recurrence count: 0 (open; to be measured after verification).
- Fix effort: to be recorded after the fault-injection layer is implemented.

## Metrics and status

- Status: **Open**. All three gaps require scenario completion, mechanism fixes, and real-device or fault-injection review before closure.
- Ownership: maintainers (rule review, gate implementation, postmortem review and closure); the acceptor performs real-device verification and records results.
- Next review: 2026-01-06.

| Legacy gap | Problem category | Root-cause type | Linked rules | Recurrence-prevention vehicle | Status | Recurrence count | Fix effort |
|---|---|---|---|---|---|---|---|
| QQ face markup passthrough | `platform-markup-passthrough` | `rendering-layer-missing` | R-004, R-003 | Rendering-layer normalization + face scenarios + real-device smoke | Open | 0 | To be recorded |
| Group @ echo not verified on device | `real-device-coverage-gap` | `environment-and-checklist-missing` | R-003 | Group scenario YAML + real-device smoke checklist | Open | 0 | To be recorded |
| Gateway fault paths lack injection | `fault-injection-coverage-gap` | `unit-only-testing` | R-003 | Fault-injection layer + fault-degradation scenarios + CI gate | Open | 0 | To be recorded |
