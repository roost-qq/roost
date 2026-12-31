<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ Official face semantics normalization

## Identifier

R-004

## Source

Postmortems `PM-0001` (task 001 delivery and real-device validation gap; private echo returned inbound face markup verbatim) and `PM-0003` (task 032 — QQ official face semantics and native outbound, delivered 2026-12-31; model placeholder leak: a local Ollama model echoed the `[face:1]` placeholder and it was sent verbatim to QQ).

## Rule

QQ Official delivers faces as raw text markup of the form `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">` rather than as a dedicated rich-media segment. Adapter normalization and upstream rendering must follow these semantics and boundaries:

1. **faceType semantics layering**: `faceType=1` is a system yellow face whose `faceId` shares the code-table id space; `faceType=4/6` (stickers/super faces) use a different id space (`faceId` may be `"0"`). **Never consult a table across kinds** (`faceId="0"` on a sticker must not become 惊讶). Unknown `faceType` degrades to a safe placeholder; the numeric `faceType` is never used as a name.
2. **ext is the authoritative name**: `ext` is a base64(JSON `{"text":"name"}`) payload provided by the platform and takes priority over id-table lookup. Failed decoding, overlength (>512), control characters, angle brackets, invalid JSON or non-string `text` are rejected without ever echoing the raw payload.
3. **Protocol code table**: the system-face `faceId↔name` table and aliases live only in `@roost/qq-face` (NapCat-derived data cross-checked against local inbound samples; see the `table.ts` header comment and attribution). Other packages must not embed QQ code tables, `faceType` semantics or the `0x14` encoding.
4. **Model-visible canonical syntax**: system faces are `【表情: 名称】` (full/half-width colon and whitespace tolerated, aliases supported); stickers are `[表情包: 名称]`/`[表情包]` (context only, never sendable). Legacy `[face:<type>]` placeholders are never produced; historical placeholder text is removed in the adapter outbound pipeline via `@roost/face-markup` `stripLegacyFacePlaceholders` (ownership: adapter pipeline; may sink into a generic outbound wrapper if future platforms need it), locked by tests.
5. **Native outbound encoding**: `【表情: 名称】` maps to `String.fromCharCode(0x14, faceId)` (protocol `faceId`); unknown names, sticker marks and truncated marks are dropped without residue; residual valid raw `<faceType=...>` tags are converted to canonical display text and malformed prefixes are dropped. The `0x14+faceId` encoding is not covered by the official documentation and follows a real-device-measured/community convention (NapCat), pending real-device re-verification.
6. **Capability degradation**: markdown or control-char-unsafe channels (`markdownSafe`) must **strip** face markup instead of injecting `0x14`; platforms without native faces degrade per their codec contract (emoji or plain-text stripping). The core (agent-core/agent-command/echo) only depends on the platform-neutral contracts (`@roost/sdk` FaceCodec, `@roost/face-markup`) and never references platform implementations.
7. **Truncation and empty messages**: splitting/truncation must never cut a `【表情: ...】` mark or a `0x14+code-unit` pair in half; messages whose sanitized content is empty are never sent as empty messages (agent-command drops them, the adapter send layer rejects them).

When other platforms introduce rich-media or emoji fields, normalization and degradation must likewise occur at the adapter boundary per their codec, rather than in individual application paths.

## Gate / Test

Adapter-boundary face semantic parsing (including the adversarial `ext` matrix), native `0x14` encoding, markdown stripping, truncation pair protection and empty-content rejection landed in 032 (`packages/qq-face`, `packages/face-markup`, adapter/agent-core/agent-command/echo unit tests, the qq-adapter-flow end-to-end integration test and the second-platform fake codec extension test); mark protection in splitting is locked by agent-core `splitReply`/`truncateReply` tests; the real-device face echo smoke check remains for the main session.

## Effective version

0.1.0 (effective immediately; 032 rewrote the semantics and closed PM-0003, real-device smoke pending).

## Status

active

## References

`docs/postmortems/0001-qq-echo-legacy-gaps.en.md`, `docs/postmortems/0003-face-placeholder-leak.en.md`, `docs/adr/0002-official-qq-adapter.en.md`, `docs/conventions/boundaries.en.md`, `scenarios/README.md`.
