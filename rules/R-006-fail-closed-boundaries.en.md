<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-006 Fail-closed boundaries and explicit rejection

## Identifier

R-006

## Source

Postmortem `PM-0002` (review #22 silently ignored policy, #24 stringly-typed identity and fail-open group switch); convention `docs/conventions/boundaries.en.md`.

## Rule

Security-sensitive boundaries must default-deny, stay structurally explicit and reject unsupported options:

1. **Identity matching**: `platform:id` is a platform-qualified identity (split on the first `:`; later colons belong to the id) and matches only when both platform and id equal the target; entries without `:` are platform-agnostic raw ids matching only `target.id`; empty/malformed entries never match; never compare a qualified entry against another platform's `target.id` and never use loose fallbacks.
2. **Key encoding**: composite fields used as map/store keys (`scopeId`, group-switch key, cache keys, migration identifiers) must use structured encoding or reversible escaping with collision tests for separators/control characters; no unescaped concatenation.
3. **Explicit rejection**: fields typed as extension points (`ScopePolicy.group: "per-member" | "hybrid"`, `memoryScope`, `threadInherit`, unsupported `dmScope`/`container`, provider reserved fields, unsupported service names) must be validated and rejected with a readable error until implemented; never silently ignored or defaulted.
4. **Fail-closed controls**: permissions, group switches, allow/deny lists and rate limits must deny by default when persistence/reads fail and return readable failures; writes must succeed before memory/confirmation updates; read errors keep the last known denied state or deny when unknown; development fallback is limited to the explicit, warned, documented "storage not provided" case.

## Gate / Test

Code review plus unit/integration negative tests (identity spoofing, key collisions, unsupported policy, failure injection); SDK `parseIdentity`/`matchesIdentity`/`encodeKey`/`decodeKey` landed in 022, structured group-switch keys (v2) in 024, and `roost audit --tests` is wired into `check:gates` by 023; automated lint/config checks follow. Fix task 020 provides the first regression suite.

## Effective version

0.1.0 (effective immediately; fixes in 020/022/023/024).

## Status

active

## References

`docs/conventions/boundaries.en.md`, `docs/postmortems/0002-first-review-p1-postmortem.en.md`, `packages/agent-command/README.md`, `packages/sdk/src/session.ts`.
