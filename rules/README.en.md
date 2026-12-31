<!-- SPDX-License-Identifier: MPL-2.0 -->

# Rules

This is the rule catalog (rules as code). Each rule states its identifier, source (postmortem identifier or task/audit), rule description, corresponding gate or test, effective version, and status. Rules are maintained as zh/en pairs; the Chinese index is `rules/README.md`.

- Rule changes require review (CODEOWNERS); obsolete rules are downgraded or removed during quarterly review.
- Every rule must be executable or mechanically checkable; slogans are not permitted. New rules must cite a postmortem or audit source.
- See the Roost product plan §2.26 and postmortems `docs/postmortems/0001-qq-echo-legacy-gaps.en.md` (R-001–R-005) and `docs/postmortems/0002-first-review-p1-postmortem.en.md` (R-006–R-009).

## Rule index

| Identifier | slug | Rule summary | Gate / Test | Status |
|---|---|---|---|---|
| R-001 | `spdx-and-license` | Source files carry `// SPDX-License-Identifier: MPL-2.0` (line 2 for shebang files); package and manifest `license` is `MPL-2.0`. | `check:spdx` (wired into `check:gates`) | active |
| R-002 | `naming` | Package, module, service contract, event, and error-code names follow `docs/conventions/naming.md`; colon service names and default exports are prohibited. | Code review + subsequent lint | active |
| R-003 | `scenario-coverage` | Features require scenario YAML covering normal, boundary, permission denied, fault degradation, and module interaction; `expect` is mandatory and must include cross-tenant/fault-injection/cross-module negative paths; negative zero-send scenarios must provide both a target send surface and external input (removing the check must fail); `roost audit --tests` must land and be wired into `check:gates`. | `roost audit --tests` (landed as the `tests-audit` check of `check:gates`, see PM-0002) + mutation proof | active |
| R-004 | `qq-face-text` | QQ Official face markup arrives as raw `<faceType=...>` text; rendering and outbound paths must normalize it and never pass it through verbatim; outbound never emits `0x14` — system faces go through rich-media images with safe degradation. | Unit/e2e tests + real-device smoke pending | active |
| R-005 | `coverage-source` | Coverage is accounted against TS sources (`packages/*/src/*.ts`); `dist/*.js`-only accounting is prohibited. | `check:gates` + Codecov patch | active |
| R-006 | `fail-closed-boundaries` | Identity (`platform:id` vs plain raw id separation), composite key encoding, explicit rejection of unsupported config/reserved fields, fail-closed security controls (confirm after persist, deny on read errors). | Code review + negative tests (lint/validation to land) | active |
| R-007 | `atomic-module-lifecycle` | Atomic module install/lifecycle: roll back completed steps in reverse on failure, leaving no listener/service/timer; kernel runs disposers when `apply` fails. | Failure-injection tests + kernel mechanism task | active |
| R-008 | `cross-tenant-origin-isolation` | Event modules filter origin by `platform + botAccount(+channel/member)`; multi-bot selects adapters by account and verifies them; replies return only to the origin entry. | Multi-platform/account negative tests + scenarios (test-kit fixtures later) | active |
| R-009 | `redaction-and-bounded-async` | Redaction covers keys/auth headers and every error surface (cause/statusText/stream errors/callbacks/logs); waits and cleanup are cancellable or bounded; failed turns do not enter history. | Fault-injection/pathological-stream/redaction tests | active |
| R-010 | `file-storage` | Write-once blobs committed atomically without overwrite, read-time hash verification, quarantine and sha256 anti-replay blacklists; retention hangs on usage (pinned while referenced) with per-kind TTL/quota; path/symlink/MIME-magic and scope/owner/refKind boundaries; explicit 002 rejection of unimplemented reserved fields. | `check:gates` (L1/size/docs) + negative tests and mutation proofs | active |

## Paired files

| 中文 | English |
|---|---|
| `rules/R-001-spdx-and-license.md` | `rules/R-001-spdx-and-license.en.md` |
| `rules/R-002-naming.md` | `rules/R-002-naming.en.md` |
| `rules/R-003-scenario-coverage.md` | `rules/R-003-scenario-coverage.en.md` |
| `rules/R-004-qq-face-text.md` | `rules/R-004-qq-face-text.en.md` |
| `rules/R-005-coverage-source.md` | `rules/R-005-coverage-source.en.md` |
| `rules/R-006-fail-closed-boundaries.md` | `rules/R-006-fail-closed-boundaries.en.md` |
| `rules/R-007-atomic-module-lifecycle.md` | `rules/R-007-atomic-module-lifecycle.en.md` |
| `rules/R-008-cross-tenant-origin-isolation.md` | `rules/R-008-cross-tenant-origin-isolation.en.md` |
| `rules/R-009-redaction-and-bounded-async.md` | `rules/R-009-redaction-and-bounded-async.en.md` |
| `rules/R-010-file-storage.md` | `rules/R-010-file-storage.en.md` |

> Boundary details and the negative-test checklist are in `docs/conventions/boundaries.en.md` (zh/en pair); source postmortem `docs/postmortems/0002-first-review-p1-postmortem.en.md`.
