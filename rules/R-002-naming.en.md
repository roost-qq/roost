<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-002 Unified naming

## Identifier

R-002

## Source

Task 001 adapter contract audit (`docs/conventions/naming.md`) and task 002 CLI and error-code audit (PR #8).

## Rule

Package names, module names, service contracts, event names, error codes, and code identifiers must follow `docs/conventions/naming.md`: concrete service names use `<domain>.<name>@<major>` (for example `adapter.qq-official@1`), event names use `<domain>.<past-tense-verb>` (for example `message.received`), and error codes use `ROOST-E-<DOMAIN>-<NNN>` (for example `ROOST-E-CLI-002`). Colon-separated service names (such as `adapter:qq-official`) and default exports are prohibited; all exports must be named, boolean fields use `is` / `has` / `can` prefixes, and duration fields carry unit suffixes. Exceptions for legacy base feature package names (e.g. `session-builtin`), `platform:<name>` platform declarations in `provides`, `scenarios/<module>/<slug>.scenario.yaml` scenario file names and pnpm script aliases (e.g. `test:scenario`) follow the matching clauses in `docs/conventions/naming.md`.

## Gate / Test

Code review; subsequent lint rules (until implemented, verify item by item against `docs/conventions/naming.md`).

## Effective version

0.1.0

## Status

active

## References

`docs/conventions/naming.md`, `docs/conventions/naming.en.md`, `docs/adr/0001-monorepo-and-kernel-contract.en.md`.
