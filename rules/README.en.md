<!-- SPDX-License-Identifier: MPL-2.0 -->

# Rules

This is the rule catalog (rules as code). Each rule states its identifier, source (postmortem identifier or task/audit), rule description, corresponding gate or test, effective version, and status. Rules are maintained as zh/en pairs; the Chinese index is `rules/README.md`.

- Rule changes require review (CODEOWNERS); obsolete rules are downgraded or removed during quarterly review.
- Every rule must be executable or mechanically checkable; slogans are not permitted. New rules must cite a postmortem or audit source.
- See the Roost product plan §2.26 and postmortem `docs/postmortems/0001-qq-echo-legacy-gaps.en.md`.

## Rule index

| Identifier | slug | Rule summary | Gate / Test | Status |
|---|---|---|---|---|
| R-001 | `spdx-and-license` | Source files carry `// SPDX-License-Identifier: MPL-2.0` (line 2 for shebang files); package and manifest `license` is `MPL-2.0`. | `check:spdx` (task 003, wired into `check:gates`) | active |
| R-002 | `naming` | Package, module, service contract, event, and error-code names follow `docs/conventions/naming.md`; colon service names and default exports are prohibited. | Code review + subsequent lint | active |
| R-003 | `scenario-coverage` | Features require scenario YAML covering normal, boundary, permission denied, fault degradation, and module interaction; `expect` is mandatory. | `roost audit --tests` (pending) | active |
| R-004 | `qq-face-text` | QQ Official face markup arrives as raw `<faceType=...>` text; rendering and outbound paths must normalize it and never pass it through verbatim. | Pending scenario coverage (task 006) | active |
| R-005 | `coverage-source` | Coverage is accounted against TS sources (`packages/*/src/*.ts`); `dist/*.js`-only accounting is prohibited. | `check:gates` + Codecov patch (task 003) | active |

## Paired files

| 中文 | English |
|---|---|
| `rules/R-001-spdx-and-license.md` | `rules/R-001-spdx-and-license.en.md` |
| `rules/R-002-naming.md` | `rules/R-002-naming.en.md` |
| `rules/R-003-scenario-coverage.md` | `rules/R-003-scenario-coverage.en.md` |
| `rules/R-004-qq-face-text.md` | `rules/R-004-qq-face-text.en.md` |
| `rules/R-005-coverage-source.md` | `rules/R-005-coverage-source.en.md` |
