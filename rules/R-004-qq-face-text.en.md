<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ Official face semantics normalization

## Identifier

R-004

## Source

Postmortems `PM-0001` (task 001 delivery and real-device validation gap; private echo returned inbound face markup verbatim), `PM-0003` (task 032 — QQ official face semantics and native outbound, delivered 2026-12-31; model placeholder leak: a local Ollama model echoed the `[face:1]` placeholder and it was sent verbatim to QQ) and `PM-0004` (task 035 — native `0x14` renders as tofu on PC QQ; switched to official rich-media image faces, delivered 2026-12-31).

## Rule

QQ Official delivers faces as raw text markup of the form `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">` rather than as a dedicated rich-media segment. Adapter normalization and upstream rendering must follow these semantics and boundaries:

1. **faceType semantics layering**: `faceType=1` is a system yellow face whose `faceId` shares the code-table id space; `faceType=4/6` (stickers/super faces) use a different id space (`faceId` may be `"0"`). **Never consult a table across kinds** (`faceId="0"` on a sticker must not become 惊讶). Unknown `faceType` degrades to a safe placeholder; the numeric `faceType` is never used as a name.
2. **ext is the authoritative name**: `ext` is a base64(JSON `{"text":"name"}`) payload provided by the platform and takes priority over id-table lookup. Failed decoding, overlength (>512), control characters, angle/bracket separators (`<>[]【】`), line/paragraph separators (U+2028/U+2029), bidi direction controls, zero-width/invisible characters, invalid JSON or non-string `text` are rejected without ever echoing the raw payload (one safe-charset policy shared by system and sticker names; invalid names degrade to the safe placeholder so no `]`-suffix residue or forged nested system marks can survive).
3. **Protocol code table**: the system-face `faceId↔name` table and aliases live only in `@roost/qq-face` (NapCat-derived data cross-checked against local inbound samples; see the `table.ts` header comment and attribution). Other packages must not embed QQ code tables, `faceType` semantics or the `0x14` encoding.
4. **Model-visible canonical syntax**: system faces are `【表情: 名称】` (full/half-width colon and whitespace tolerated, aliases supported); stickers are `[表情包: 名称]`/`[表情包]` (context only, never sendable). Legacy `[face:<type>]` placeholders are never produced; historical placeholder text is removed in the adapter outbound pipeline via `@roost/face-markup` `stripLegacyFacePlaceholders` (ownership: adapter pipeline; may sink into a generic outbound wrapper if future platforms need it), locked by tests.
5. **Image-face outbound (no `0x14`)**: `【表情: 名称】` must **not** be encoded as `String.fromCharCode(0x14, faceId)` anymore (PC QQ does not recognize it — 2026-11-22 real-device conclusion). `@roost/qq-face`'s `planFaceOutbound` plans ordered text/face segments (canonical marks, aliases, full/half-width colon and whitespace; unknown names, stickers, truncated tails, bare `【表情】`, legacy `[face:N]` and raw `<faceType=...>` are cleaned; control characters/lone surrogates are sanitized), and the adapter sends system faces through `@roost/qq-media` as QQ official rich-media image messages: `/files` upload (`file_type=1`, base64 `file_data`, `file_name`, `srv_send_msg=false`, bounded content-hash cache with server `ttl` expiry) followed by `msg_type=7` (`media:{file_info}`, `content:" "`). Assets are fetched on demand (local `ROOST_QQ_FACE_IMAGE_DIR` override → `dataDir` cache → whitelisted https download with timeout/size/dimension/PNG-JPEG magic and content-type/redirect-host checks and a failure negative cache); **Tencent face image binaries must never be bundled with the repository or release artifacts**. No outbound path may produce `0x14` or literal `【表情`/`[face:`/`<faceType`; `decodeFaceChars` is for reading legacy logs only.
6. **Capability degradation**: `markdownSafe` channels and `ROOST_QQ_FACE_IMAGES=off` only strip face marks, inject no control characters and send no images; unavailable/timed-out/non-image/oversized assets, upload failures or malformed responses and image send failures all degrade to plain text with face marks stripped (adjacent text merges, body text is never lost, no retry storms, error summaries redacted); when image outbound is off no network request other than QQ API is made. Platforms without native faces degrade per their codec contract; the core (agent-core/agent-command/echo) depends only on platform-neutral contracts (`@roost/sdk` FaceCodec, `@roost/face-markup`) and never references platform implementations.
7. **Truncation, quota and empty messages**: splitting/truncation must never cut a `【表情: ...】` mark, a legacy `[face:N]` placeholder or a raw `<faceType=...>` tag; within one passive reply (at most 5 replies per group `msg_id` within a 5-minute window anchored to message receive time; **automatic and explicit `reply` sends share the same quota and window**) text and image parts are sent in document order, and image messages consume quota and increment `msg_seq` too; an untracked/expired/exhausted explicit target fails safe (proactive send without passive identity; state is never silently re-created and `msg_seq` never resets; cache eviction burns a seq watermark to prevent repeats); when quota is short, text is preserved and images are trimmed to the remaining quota, and an exhausted quota degrades to a proactive text message; messages whose sanitized content is empty (including pure-face messages with no available image and chunks consisting only of removable markup) are never sent as empty messages (agent-command skips them, the adapter send layer rejects them).

When other platforms introduce rich-media or emoji fields, normalization and degradation must likewise occur at the adapter boundary per their codec, rather than in individual application paths.

## Gate / Test

Adapter-boundary face semantic parsing (including the adversarial `ext` matrix), `planFaceOutbound` planning/cleaning, no `0x14`/literal markup, and image download/upload/cache/degradation/quota/path safety landed with the implementation (`packages/qq-face`, `packages/qq-media`, adapter/runtime/agent-command/echo unit tests, the qq-adapter-flow end-to-end integration test and the second-platform fake codec extension test); mark protection in splitting is locked by agent-core `splitReply`/`truncateReply` tests; the PC and mobile real-device image-face echo smoke check remains with maintainers after merge.

## Effective version

0.1.0 (effective immediately; 035 removed `0x14` outbound and switched to media images + safe degradation, real-device smoke pending).

## Status

active

## References

`docs/postmortems/0001-qq-echo-legacy-gaps.en.md`, `docs/postmortems/0003-face-placeholder-leak.en.md`, `docs/postmortems/0004-native-face-pc-unusable.en.md`, `docs/adr/0002-official-qq-adapter.en.md`, `docs/conventions/boundaries.en.md`, `scenarios/README.md`.
