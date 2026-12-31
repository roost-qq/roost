---
id: PM-0003-EN
title: PM-0003 face placeholder leak and QQ face semantics postmortem
lang: en
type: postmortem
status: active
updated: 2026-12-31
tags: [postmortem, qq-official, face, model-output, boundaries]
summary: Registers the face placeholder leak closed by task 032: a local Ollama model echoed the legacy `[face:1]` placeholder verbatim to QQ; root causes (learnable placeholder, faceType semantics confusion, platform semantics baked into the core), the layered fix (face-markup/qq-face/FaceCodec), rule R-004 updates and regression tests.
related: [PM-0001, PM-0003, R-004]
translationOf: PM-0003
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0003 Face placeholder leak and QQ face semantics postmortem

## Overview

Real-device integration (local Ollama `roost-probe` + a real QQ test bot) showed that inbound QQ system faces were rendered as the `[face:1]` placeholder text into the model context; a small local model echoed `[face:1]` as ordinary text and the reply reached the QQ client as literal `[face:1]` instead of a real face. This postmortem is closed by task 032 (QQ official face semantics and native outbound, delivered 2026-12-31) and registers root causes, the layered fix and regression mechanisms. Fixes live in `rules/R-004-qq-face-text.md`, `packages/face-markup` and `packages/qq-face`.

## 1. Symptom and reproduction

- Send a system face to the bot (e.g. the ghost face `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">`).
- The model context contains the literal `[face:1]` (the legacy `[face:<faceType>]` placeholder).
- The model echoes `[face:1]`; the text passes `toQQPayload` sanitization unchanged and the QQ client displays `[face:1]`.
- Secondary symptom: sticker messages (`faceType=4/6`) were mislabeled in history as system faces (`faceId="0"` resolving to 惊讶), misleading the model.

## 2. Root cause analysis (5 Whys)

1. The client showed `[face:1]` ← the model emitted `[face:1]` ← the model learned it from history/context ← **the placeholder was learnable plain text**, injected into prompts by agent-command rendering face segments as `[face:<faceType>]`.
2. Why a numeric placeholder ← 024 treated faces as a semantic-free placeholder type, without separating system-face and sticker id spaces and without a sendable canonical syntax.
3. Why no canonical syntax ← inbound parsing and outbound encoding lived in different layers without a shared "model-visible syntax" contract; outbound only sanitized, never encoded.
4. Why stickers were misjudged ← inbound/outbound looked `faceId` up in the system-face table without layering by `faceType` (`faceId` is not comparable across kinds).
5. Why the layering was missing ← QQ-specific semantics (code table, `0x14`, `faceType`) were scattered between the generic core and the adapter with no platform-neutral contract; future platforms had no way to degrade per capability.

**Mechanism root causes**: platform-specific semantics baked into the generic core + a learnable model-visible placeholder + outbound sanitize-only (no encoding).

## 3. Timeline and evidence

| Time | Event |
|---|---|
| 2026-12-30 | Main session real-device integration finds `[face:1]` text reaching the QQ client; task 032 (QQ official face semantics and native outbound) issued |
| 2026-12-31 | Official docs reviewed (send-message API, msg_type, passive-reply limits; the `<faceType>` tag and `0x14+faceId` are not documented) and the NapCat-derived code table cross-checked |
| 2026-12-31 | 032 lands the layered fix with 41 new tests; `pnpm test` 673/673 passing (real-device log summary redacted: inbound content contains `<faceType=1,faceId="187",ext=…>`, outbound content `…0x14 0xBB…`, no message bodies retained) |

## 4. Fix semantics

1. **Inbound**: structurally parsed `<faceType=...>` tags are normalized by `@roost/qq-face` into `kind`/`name`/`display` face segments; `faceType=1` treats the official `ext` name as authoritative, falls back to the table by `faceId`, and degrades to `【表情】` when unknown; `faceType=4/6` take their name only from `ext` (`[表情包: 名称]`/`[表情包]`) and never consult the system-face table; unknown `faceType` degrades safely to `[表情]`; adversarial `ext` (overlength/invalid JSON/control chars/angle brackets/non-UTF-8) is rejected without echoing the raw payload.
2. **Model syntax**: the core renders `【表情: 名称】`/`[表情包: 名称]` uniformly; the `[face:<type>]` placeholder is removed entirely; `DEFAULT_SYSTEM_PROMPT` gains one concise syntax sentence (configurable override).
3. **Outbound**: an injectable `FaceCodec` encodes `【表情: 名称】` as `0x14+faceId` (protocol id, aliases, full/half-width colon); unknown/sticker/truncated marks are dropped; residual raw `<faceType=...>` tags convert to canonical text, malformed prefixes drop; legacy `[face:N]` is removed in the adapter outbound pipeline via `stripLegacyFacePlaceholders` (may sink into a generic outbound wrapper if future platforms need it); `markdownSafe` channels strip; truncation protects the `0x14` code-unit pair; sanitized-empty content is rejected at the send layer.
4. **Layering**: `@roost/sdk` gains incremental contracts (`FaceKind`/`NormalizedFaceSegment`/`FaceCodec`/`CANONICAL_FACE_MARKS`); `@roost/face-markup` provides the platform-neutral syntax and a fallback codec; `@roost/qq-face` holds the QQ code table and codec; the core depends only on neutral contracts with no QQ hardcoding (proven by the second-platform fake codec test).

## 5. Recurrence prevention and tests

- Regression matrix: 18+ `qq-face` tests (adversarial ext matrix, faceType layering, encode/decode idempotence), 12 `face-markup` tests (syntax/stripping/range scanning/second-platform fake codec), 12 adapter tests (encode/strip/markdown/truncation/empty content), agent-core split/truncate mark protection, and the qq-adapter-flow end-to-end test (inbound face → model → outbound 0x14).
- "Break-proof evidence": restoring the `[face:1]` placeholder / letting stickers consult the system table / passing unknown names through / splitting the `0x14` pair on truncation / not stripping on markdown each fail the corresponding tests before being reverted (see the 032 report §break-proof evidence).
- Rule update: R-004 rewritten as seven semantic boundaries; the real-device echo smoke test (client shows real faces, no `[face:1]`/raw markup text) is executed by the main session.

## 6. Remaining items

- `0x14+faceId` is undocumented officially and needs real-device re-verification; sticker/rich-media outbound is not supported by the official text API — context marking/stripping only.
- Other platform codecs are contract-validated only (face-markup fake codec); no real platform implemented.
- The NapCatQQ repository was archived on 2026-11-12 (`105f38e`) and its historical face.js is unreachable; the code table relies on local sample validation and must be reconciled with official updates.
