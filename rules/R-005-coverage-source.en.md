<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-005 TypeScript-source coverage accounting

## Identifier

R-005

## Source

Coverage accounting audit in task 003 (PR #9) and the measurement requirements of the Roost product plan §2.26.

## Rule

Code coverage must be accounted against TypeScript source files (`packages/*/src/*.ts`); tests run TypeScript sources directly through the type-stripping loader and coverage is accounted on those sources (there is currently no dist→TS mapping step; if tests ever execute against build artifacts, lcov `SF:` entries must be mapped back to the corresponding TS sources). Reporting coverage solely for `dist/*.js` compiled artifacts, or substituting artifact coverage for source coverage, is prohibited. CI runs the test suite once to emit both junit and lcov reports; Codecov patch checks and coverage thresholds use the same source accounting, with patch coverage at or above 85%.

## Gate / Test

`check:gates` (implemented in task 003) plus the Codecov patch check (required branch-protection check). Since task 023 an automated check `scripts/check-coverage-source.mjs` runs as the `coverage-source` item of `check:gates`:

- the root `package.json` `scripts["test:coverage"]` must enable `--experimental-test-coverage`, include `--test-coverage-include="packages/*/src/**/*.ts"` (include entries must not mention `dist`), and emit an lcov report;
- `codecov.yml` must exist, `coverage.status.patch.default.target` must be at least 85%, `ignore` must not contain `dist` paths or ignore TS sources, and coverage path filters (`paths` / `include`) must not point at `dist` and must point at `src`;
- when `coverage/lcov.info` exists, every `SF:` entry must be a relative path matching `packages/<pkg>/src/**/*.ts` with no absolute path, `..` or `dist/`; when the file is absent the sub-check is skipped while configuration checks still run (no false failure).

Violations report `file:line` and a reason and fail `check:gates`.

## Effective version

0.1.0 (effective immediately; gate landed with task 003, the `coverage-source` automated check landed with task 023).

## Status

active

## References

`codecov.yml`, `AGENTS.md`, `docs/adr/0001-monorepo-and-kernel-contract.en.md`.
