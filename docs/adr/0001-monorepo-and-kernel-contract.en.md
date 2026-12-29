---
id: ADR-0001-EN
title: ADR-0001 Monorepo layout and kernel contract baseline
lang: en
type: adr
status: active
updated: 2026-12-30
tags: [adr, monorepo, kernel]
summary: Roost uses a single-repo multi-package layout; the kernel has zero runtime dependencies and reaches platform capabilities only through the Host API; packages ship tsc-emitted JS.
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
4. `@roost/host-node` is the only package importing `node:fs`, `node:crypto` and `node:os` directly and exposes the Host API.
5. TypeScript is the source of truth; release artifacts are emitted by `tsc` into `dist/`; tests run against release artifacts.
6. Main license is MPL-2.0; new files carry SPDX headers.

## Consequences

- New packages follow the same layout and scripts (`build`, `typecheck`).
- Mobile shells implement the same Host API with native bridges instead of Node built-ins.
- Dependency direction: `cli → host-node`; `sdk` is standalone; the kernel depends on no `@roost/*` package.
