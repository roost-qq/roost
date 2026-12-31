---
id: PKG-QQ-FACE-EN
title: "@roost/qq-face QQ official face semantics and outbound planning"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [qq-official, face, codec, planner]
summary: QQ system face code table and aliases, inbound <faceType=...> normalization, outbound planFaceOutbound ordered segments (no more 0x14 encoding), face image URL mapping and copyright notes; zero binaries, no global state.
related: [PKG-QQ-FACE, PKG-QQ-MEDIA-EN, R-004]
translationOf: PKG-QQ-FACE
---

# @roost/qq-face

## Purpose

`@roost/qq-face` is the QQ official face semantics package (`FaceCodec` implementation and pure-function planner). It only holds factual QQ protocol `faceId↔name` data, inbound `<faceType=...>` normalization, outbound face segment planning and face image URL mapping; it ships no binary images, performs no network access and keeps no global state.

## Data provenance and copyright

- **Code table**: `QQ_FACE_TABLE`/`QQ_FACE_ALIASES` in `src/table.ts` are factual `protocol faceId ↔ current official name` mappings following NapCatQQ `lib/face.js` (archived 2026-11-12), cross-checked entry by entry against 21 real inbound `<faceType=1,faceId,ext>` samples (including 481/489/496/498 additions); only factual data was carried over, no upstream code copied. Aliases (`强→赞`, `大兵→悠闲`, `NO→不`, `OK→好`, `弱→踩`, `骚扰→戳一戳`, `中！→中!`) resolve to the same `faceId`.
- **Face images**: pictures belong to Tencent and are **never bundled with the repository or release artifacts**. `faceImageUrl({ faceId })` builds the deterministic QFace path `https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png` (128×128, `emojiId == faceId`, no index needed); `faceImageFileName({ faceId, mime })` yields `<faceId>.png` / `<faceId>.jpg` (numeric only, no path traversal). Downloads and caching are performed on demand by `@roost/qq-media` with the whitelist in `QQ_FACE_IMAGE_ALLOWED_HOSTS` (`koishi.js.org`, `qzonestyle.gtimg.cn`).

## Inbound semantics

- `<faceType=1,faceId="…",ext="…">` normalizes to `kind:"system"`: `ext` (base64 JSON `{"text":name}`, ≤512 chars, strict charset ≤12 chars) is the authoritative name, falling back to the table by `faceId`, then to the safe placeholder `【表情】`; `faceType=4/6` is `kind:"sticker"` taking its name only from `ext` (`[表情包: 名称]`/`[表情包]`) and never consulting the system table; unknown/malformed `faceType` is `kind:"unknown"` (`[表情]`). Illegal/overlong `ext` payloads with control characters, angle/bracket separators (`<>[]【】`), line/paragraph separators, bidi direction controls or zero-width/invisible characters are rejected (one safe-charset policy shared by system and sticker names), degrading to the safe placeholder (`【表情】`/`[表情包]`) without echoing the raw string.
- `parseContentSegments`/`replaceFaceMarkers` parse raw `<faceType=...>` tags (single/double quotes, commas inside quotes, escaped quotes, arbitrary attribute order); unclosed/malformed tags stay as text inbound and are cleaned outbound.

## Outbound semantics (no more `0x14`)

- `planFaceOutbound({ text } | string)` returns ordered segments `{kind:"text", text}` / `{kind:"face", name, faceId}`: canonical `【表情: 名称】` (full/half-width colon, whitespace, aliases resolved to canonical names), adjacent text merged, whitespace-only text dropped; unknown names, sticker marks, truncated tails, bare `【表情】`, legacy `[face:N]` and raw `<faceType=...>` (valid system tags become face segments, malformed prefixes dropped) are cleaned, never emitting literal markup; `sanitizeOutboundText` removes C0/C1 controls (keeping `\n`/`\t`, normalizing `\r\n` to `\n`) and replaces lone surrogates with U+FFFD.
- `qqFaceCodec`: `supportsNativeFaces: false`, `markdownSafe: false`; `renderOutbound`/`stripFaceMarks` only strip face marks (including bare `【表情】`) and never produce `0x14`; `encodeFaceMarks` is kept as a compatibility alias (strip-only). `QQ_FACE_ENCODE_PREFIX = 0x14` exists only for assertions and is not used outbound.
- `decodeFaceChars` is only for reading legacy `0x14+faceId` logs (unknown ids kept verbatim).

## Exports

Face semantics: `QQ_FACE_TABLE`, `QQ_FACE_ALIASES`, `QQ_FACE_NAME_MAX`, `faceIdByName`, `faceNameById`, `systemFaceNameFromExt`, `stickerFaceNameFromExt`, `normalizeFaceTag`, `parseContentSegments`, `replaceFaceMarkers`, `planFaceOutbound`, `sanitizeOutboundText`, `faceImageUrl`, `faceImageFileName`, `QQ_FACE_IMAGE_ALLOWED_HOSTS`, `QQ_FACE_IMAGE_MAX_ID`, `encodeFaceMarks`, `stripAllFaceMarks`, `decodeFaceChars`, `qqFaceCodec`.

Shared QQ media helpers (used by `@roost/qq-media` to keep that package within its line budget): `toQQPayload`, `planQQOutboundParts`, `planQQOutboundFromText`, `buildQQPartPayload`, `QQ_OFFICIAL_CAPABILITIES`, `replaceLoneSurrogates`, `truncateWellFormed`, `sanitizeSummary`, `base64Encode`, `sha256Hex`, `validateImageBytes`, `createNodeMediaFs` and their types (`QQOutboundPart`, `ImageMime`, `MediaFs`, etc.).

## Tests

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-face/test/*.test.mjs
```

Covers table/aliases, adversarial `ext` matrix, faceType layering, raw tag parsing, `planFaceOutbound` normal/unknown/truncated/many-consecutive-faces/control-char/lone-surrogate cases, URL and file name mapping, and `qqFaceCodec` no longer encoding `0x14`.
