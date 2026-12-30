<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-003 Five-category scenario coverage

## Identifier

R-003

## Source

Roost product plan §2.23–§2.26; task 001/002 acceptance gaps (missing real-device group @ coverage and gateway fault paths); postmortem `PM-0001`; postmortem `PM-0002` (the review exposed missing cross-tenant/fault-injection/cross-module scenarios and a gate left pending).

## Rule

No feature is complete without accompanying scenario YAML (`scenarios/<module>/*.yaml`) declaring `given` / `when` / `expect` and covering all five categories: normal, boundary, permission denied, fault degradation, and module interaction. Scenarios must include **negative assertions** (cross-platform/bot/member origin isolation, identity spoofing, unsupported config rejection, storage/install/cancellation failure injection, and at least one cross-module composition path); `expect` is the sole assertion field, is mandatory, and must not be empty (empty expectations or `silent:false` alone must not pass). Scenarios must be replayable in the sandbox; fault-degradation scenarios must cover disconnection and reconnection, heartbeat timeout, duplicate delivery and never-resolving waits/cleanup. Unit tests do not substitute for scenario coverage (unit negative tests remain mandatory, see R-006–R-009).

## Gate / Test

`roost audit --tests` (**must land and be wired into `check:gates`**, not left pending, see PM-0002); the scenario runner, fixtures and base conversation scenarios are delivered by tasks 006 / mechanism tasks / later batches; acceptance requires the main session to verify negative scenarios actually run and intercept mutations.

## Effective version

0.1.0 (effective immediately; automated gate lands with the audit command).

## Status

active

## References

`scenarios/README.md`, `docs/postmortems/0001-qq-echo-legacy-gaps.en.md`, `docs/postmortems/0002-first-review-p1-postmortem.en.md`, `Roost-Product-Plan-v1.0.en.md` §2.23–§2.26.
