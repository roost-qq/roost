<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ Official face semantics normalization

## Identifier

R-004

## Source

Postmortems `PM-0001` (task 001 delivery and real-device validation gap; private echo returned inbound face markup verbatim), `PM-0003` (task 032 — QQ official face semantics and native outbound, delivered 2026-12-31; model placeholder leak: a local Ollama model echoed the `[face:1]` placeholder and it was sent verbatim to QQ) and `PM-0004` (task 035 — native `0x14` renders as tofu on PC QQ; switched to official rich-media image faces, delivered 2026-12-31; the follow-up live test confirmed `msg_type=7` splits faces into standalone large-image messages and the UX was vetoed by the owner) and `PM-0005` (task 043 — face outbound moved to Markdown `msg_type=2` inline small images over trusted direct links, delivered 2027-01-01).

## Rule

QQ Official delivers faces as raw text markup of the form `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">` rather than as a dedicated rich-media segment. Adapter normalization and upstream rendering must follow these semantics and boundaries:

1. **faceType semantics layering**: `faceType=1` is a system yellow face whose `faceId` shares the code-table id space; `faceType=4/6` (stickers/super faces) use a different id space (`faceId` may be `"0"`). **Never consult a table across kinds** (`faceId="0"` on a sticker must not become 惊讶). Unknown `faceType` degrades to a safe placeholder; the numeric `faceType` is never used as a name.
2. **ext is the authoritative name**: `ext` is a base64(JSON `{"text":"name"}`) payload provided by the platform and takes priority over id-table lookup. Failed decoding, overlength (>512), control characters, angle/bracket separators (`<>[]【】`), line/paragraph separators (U+2028/U+2029), bidi direction controls, zero-width/invisible characters, invalid JSON or non-string `text` are rejected without ever echoing the raw payload (one safe-charset policy shared by system and sticker names; invalid names degrade to the safe placeholder so no `]`-suffix residue or forged nested system marks can survive).
3. **Protocol code table**: the system-face `faceId↔name` table and aliases live only in `@roost/qq-face` (NapCat-derived data cross-checked against local inbound samples; see the `table.ts` header comment and attribution). Other packages must not embed QQ code tables, `faceType` semantics or the `0x14` encoding.
4. **Model-visible canonical syntax**: system faces are `【表情: 名称】` (full/half-width colon and whitespace tolerated, aliases supported); stickers are `[表情包: 名称]`/`[表情包]` (context only, never sendable). Legacy `[face:<type>]` placeholders are never produced; historical placeholder text is removed in the adapter outbound pipeline via `@roost/face-markup` `stripLegacyFacePlaceholders` (ownership: adapter pipeline; may sink into a generic outbound wrapper if future platforms need it), locked by tests.
5. **Single face outbound path: Markdown inline small images over direct links (no `0x14`, no rich-media splitting)**: `【表情: 名称】` must **not** be encoded as `String.fromCharCode(0x14, faceId)` (PC QQ does not recognize it — 2026-11-22 real-device conclusion) and must **not** be uploaded via `/files` and sent as a standalone `msg_type=7` large image (035 live UX veto). `@roost/qq-face`'s `planFaceOutbound` plans ordered text/face segments (canonical marks, aliases, full/half-width colon and whitespace; unknown names, stickers, truncated tails, bare `【表情】`, legacy `[face:N]` and raw `<faceType=...>` are cleaned; control characters/lone surrogates are sanitized), and code deterministically renders a **single** `msg_type=2` Markdown message: text segments are markdown-escaped (fullwidth substitution for `[`/`]`/`(`/`)`/`<`/`>` so model text can never form image/link/HTML syntax) and face segments are inlined as `![<canonical name> #<N>px #<N>px](https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png)` (the URL is built only from the fixed trusted host plus the validated numeric `faceId`; **model text or external input must never provide a URL/host**; default 20px per the owner's 2027-01-01 live decision, adjustable 8–32 via `ROOST_QQ_FACE_IMAGE_SIZE`, invalid values rejected with code 002). At runtime Roost **never downloads, caches or reads/writes any local face image**, never bundles or pre-seeds face assets, and never calls QFace/QQ media hosting/`/files`; the QQ platform transfers and renders the public URL itself (no QQ console message-URL allow-list adaptation needed). Long text is truncated safely without cutting inline image syntax. No outbound path may produce `0x14` or literal `【表情`/`[face:`/`<faceType`; `decodeFaceChars` is for reading legacy logs only.
6. **No automatic degradation**: a failed markdown send is a normal send failure (readable, redacted error, existing failure semantics; no automatic retry as rich media, no stripped-text resend, no silent success); `ROOST_QQ_FACE_IMAGES=off` is an explicit user switch that disables face outbound (all face marks stripped to plain text, no markdown images, no requests other than QQ API) — it is configuration, not degradation; `markdownSafe` channels likewise strip without images. Platforms without native faces degrade per their codec contract; the core (agent-core/agent-command/echo) depends only on platform-neutral contracts (`@roost/sdk` FaceCodec, `@roost/face-markup`) and never references platform implementations.
7. **Truncation, quota and empty messages**: splitting/truncation must never cut a `【表情: ...】` mark, a legacy `[face:N]` placeholder or a raw `<faceType=...>` tag; **a reply containing faces consumes exactly one passive reply** (at most 5 replies per group `msg_id` within the receive-time window; **automatic and explicit `reply` sends share the same quota and window**), and multiple faces inside one message increment `msg_seq` exactly once; an untracked/expired/exhausted explicit target fails safe (proactive send without passive identity; state is never silently re-created and `msg_seq` never resets; cache eviction burns a seq watermark to prevent repeats); messages whose sanitized content is empty (including chunks consisting only of removable markup) are never sent as empty messages (agent-command skips them, the adapter send layer rejects them).

When other platforms introduce rich-media or emoji fields, normalization and degradation must likewise occur at the adapter boundary per their codec, rather than in individual application paths.

## Gate / Test

Adapter-boundary face semantic parsing (including the adversarial `ext` matrix), `planFaceOutbound` planning/cleaning, markdown inline rendering and injection escaping, size configuration 002 rejection and boundaries, no `0x14`/literal markup, no-local-asset/no-network assertions (fetch/fs never invoked by the face path), no-degradation (send failures never resend), single-slot quota occupation landed with the implementation (`packages/qq-face`, `packages/qq-media`, adapter/runtime/agent-command/echo unit tests, the qq-adapter-flow end-to-end integration test and the second-platform fake codec extension test); mark protection in splitting is locked by agent-core `splitReply`/`truncateReply` tests; the PC and mobile Markdown inline small-image smoke check was confirmed by the owner's 2027-01-01 spike (20px) with a formal re-test after merge.

## Effective version

0.1.0 (effective immediately; 035 removed `0x14` outbound; 043 further removed rich-media upload/local assets/automatic degradation in favor of Markdown `msg_type=2` inline direct-link small images, default 20px, confirmed by the owner's live spike).

## Status

active

## References

`docs/postmortems/0001-qq-echo-legacy-gaps.en.md`, `docs/postmortems/0003-face-placeholder-leak.en.md`, `docs/postmortems/0004-native-face-pc-unusable.en.md`, `docs/postmortems/0005-qq-face-markdown-inline.en.md`, `docs/adr/0002-official-qq-adapter.en.md`, `docs/conventions/boundaries.en.md`, `scenarios/README.md`.
