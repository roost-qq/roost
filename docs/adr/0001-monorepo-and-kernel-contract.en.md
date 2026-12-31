---
id: ADR-0001-EN
title: ADR-0001 Monorepo layout and kernel contract baseline
lang: en
type: adr
status: active
updated: 2026-12-31
tags: [adr, monorepo, kernel]
summary: Roost uses a single-repo multi-package layout; the kernel has zero runtime dependencies; direct node:* imports follow the L1 allowlist; TypeScript is the single source of truth, tests run TS sources and tsc emits dist/ release artifacts.
related: [ADR-0001]
translationOf: ADR-0001
---

# ADR-0001 Monorepo layout and kernel contract baseline

## Context

The new Roost line must host kernel, SDK, Depot, shells and modules while reusing one kernel across desktop, DSH plugin and mobile forms.

## Decision

1. pnpm workspace monorepo with packages under `packages/*`, scope `@roost/*`.
2. `@roost/kernel` has zero runtime dependencies, uses Node built-ins and Web standards only, and is not bound to any shell.
3. Modules register through `apply(ctx, config)`; every side effect goes through reversible interfaces (`ctx.effect`, `ctx.on`, `ctx.provide`), rolled back in LIFO order on unload.
4. Direct `node:*` imports follow the L1 allowlist (identical to `NODE_ALLOWLIST` in `scripts/check-l1.mjs`): `host-node` and `cli` may import all `node:*`; `depot` only `node:crypto`; `ui-cli` only `node:fs` / `node:path`; `ui-web` only `node:http` / `node:fs` / `node:path` / `node:url` / `node:os`; all other packages import no `node:*` directly and reach platform capabilities through the Host API of `@roost/host-node`.
5. TypeScript is the single source of truth; release artifacts are emitted by `tsc` into `dist/`; `pnpm test` / `test:coverage` run TypeScript sources directly through the type-stripping loader (`packages/kernel/test/ts-loader.mjs`) with coverage accounted on TS sources; `dist/` serves releases, CLI smoke tests and `tests-audit`.
6. Main license is MPL-2.0; new files carry SPDX headers.

## Consequences

- New packages follow the same layout and scripts (`build`, `typecheck`).
- Mobile shells implement the same Host API with native bridges instead of Node built-ins.
- Dependency direction: `cli → host-node`; `sdk` is standalone; the kernel depends on no `@roost/*` package.
