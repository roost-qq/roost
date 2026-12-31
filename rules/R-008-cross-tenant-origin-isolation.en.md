<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-008 Cross-platform, cross-bot and cross-member origin isolation

## Identifier

R-008

## Source

Postmortem `PM-0002` (review #14 shared context forwards other platforms/bots to QQ; #24 cross-bot routing error; #22 member-isolation policy ignored); convention `docs/conventions/boundaries.en.md`.

## Rule

1. **Origin filtering**: event-driven modules (agent, echo, commands) handling `message.received` must verify message origin — at least `platform` and `botAccount/botId` (plus `channel`/member where multi-member isolation applies); never send all inbound messages through a fixed adapter service (such as `adapter.qq-official@1`).
2. **Routing and account verification**: select adapters by `platform + botAccount` before sending and verify the adapter account matches the message `botId`; multi-bot must not route another account's messages through the current account service; replies go only to the origin entry.
3. **Scope and member isolation**: unimplemented isolation policies (such as member-level `per-member`/`hybrid`) must be rejected explicitly, never silently degraded to group-shared; cross-platform/cross-bot/cross-member shared context is allowed only when explicitly supported and passing negative tests.
4. **Negative tests**: multi-adapter/multi-bot/multi-member fixtures must cover inbound messages from other platforms/accounts not being sent, correct reply routing, member contexts not leaking into each other, and shared context not forwarding across origins.

## Gate / Test

Code review plus negative tests: multi-platform/multi-account fixtures landed in 022 (test-kit hub), real negative origin-isolation scenario in 023 (SC-ADAPTER-QQ-008, `roost audit --tests`), account-level routing/verification in 024; scenario coverage per R-003; first fixes in task 020 (#14/#22).

## Effective version

0.1.0 (effective immediately; fixes in 020/022/023/024).

## Status

active

## References

`docs/conventions/boundaries.en.md`, `docs/postmortems/0002-first-review-p1-postmortem.en.md`, `packages/cli/src/echo.ts`, `packages/agent-command/src/plugin.ts`.
