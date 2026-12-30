<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-007 Atomic module installation and lifecycle

## Identifier

R-007

## Source

Postmortem `PM-0002` (review #24 second install failure leaves a listener bypassing the blacklist; #19 `ctx.effect` failure leaves kernel/timer; #14 runner factory failure leaves modules); convention `docs/conventions/boundaries.en.md`.

## Rule

Side effects of module `apply`/`start` (event listeners, service registration, timers, child plugins, open handles) must be atomic:

1. When any registration step fails, completed steps must be released in reverse order (`off` listeners, remove provided services, clear timers/handles), leaving no listener, service, timer or handle; a failed or repeated install must not change the behaviour of the running instance (e.g. bypass blacklists or trigger twice).
2. Preferred order: provide services before subscribing to events, or wrap the whole install in try/catch rollback. Relying on normal disposal alone does not satisfy this rule.
3. Kernel mechanism: when `apply` throws synchronously or rejects, the kernel must run the fiber's registered disposers (`provide`/`on`/`effect`) and mark `DISPOSED`; it must not merely drop the fiber record while leaving side effects.
4. Regression tests must cover partial-install failure, failed second install and uninstall failure, asserting no leftover listeners/services and that security controls (blacklist/permissions/switches) still hold.

## Gate / Test

Code review plus failure-injection tests; kernel `startFiber` rollback is delivered by the kernel mechanism task with tests; first regression suite in fix task 020.

## Effective version

0.1.0 (effective immediately; kernel rollback pending the mechanism task).

## Status

active

## References

`docs/conventions/boundaries.en.md`, `docs/postmortems/0002-first-review-p1-postmortem.en.md`, `packages/kernel/src/index.ts`, `packages/agent-command/src/plugin.ts`.
