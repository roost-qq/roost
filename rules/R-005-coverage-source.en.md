<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-005 TypeScript-source coverage accounting

## Identifier

R-005

## Source

Coverage accounting audit in task 003 (`handoff-roost/003-quality-gates/task.md`) and the measurement requirements of the Roost product plan §2.26.

## Rule

Code coverage must be accounted against TypeScript source files (`packages/*/src/*.ts`); when tests execute against build artifacts, lcov `SF:` entries must be mapped back to the corresponding TS sources. Reporting coverage solely for `dist/*.js` compiled artifacts, or substituting artifact coverage for source coverage, is prohibited. CI runs the test suite once to emit both junit and lcov reports; Codecov patch checks and coverage thresholds use the same source accounting, with patch coverage at or above 85%.

## Gate / Test

`check:gates` (implemented in task 003) plus the Codecov patch check (required branch-protection check); compliance is verified when all `SF:` entries point to `packages/*/src/*.ts` with no `dist/` entries.

## Effective version

0.1.0 (effective immediately; gate lands with task 003).

## Status

active

## References

`codecov.yml`, `AGENTS.md`, `docs/adr/0001-monorepo-and-kernel-contract.en.md`.
