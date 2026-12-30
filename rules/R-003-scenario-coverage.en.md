<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-003 Five-category scenario coverage

## Identifier

R-003

## Source

Roost product plan §2.23–§2.26; task 001/002 acceptance gaps (missing real-device group @ coverage and gateway fault paths); postmortem `PM-0001`.

## Rule

No feature is complete without accompanying scenario YAML (`scenarios/<module>/*.yaml`) declaring `given` / `when` / `expect` and covering all five categories: normal, boundary, permission denied, fault degradation, and module interaction. `expect` is the sole assertion field, is mandatory, and must not be empty. Scenarios must be replayable in the sandbox; fault-degradation scenarios must cover disconnection and reconnection, heartbeat timeout, and duplicate delivery. Unit tests do not substitute for scenario coverage.

## Gate / Test

`roost audit --tests` (pending implementation); the scenario runner and the five-category scenario suite are scheduled in tasks 004 and 006.

## Effective version

0.1.0 (effective immediately; automated gate lands with the audit command).

## Status

active

## References

`scenarios/README.md`, `docs/postmortems/0001-qq-echo-legacy-gaps.en.md`, `Roost-Product-Plan-v1.0.en.md` §2.23–§2.26.
