---
id: CONSTRAINT-QQ-OFFICIAL-FACE-PC-EN
title: "Constraint registry: QQ official bot native face (0x14) client compatibility"
lang: en
type: reference
status: active
updated: 2027-01-01
tags: [constraints, qq-official, face, real-device]
summary: "2026-11-22 real-device findings: 0x14+faceId renders only on mobile QQ plain-text msg_type=0, PC QQ does not recognize it and shows a tofu block, and the official <faceType> tag renders literally on both clients; QQ outbound must never send 0x14 or <faceType>."
translationOf: CONSTRAINT-QQ-OFFICIAL-FACE-PC
related: [CONSTRAINT-QQ-OFFICIAL-FACE-PC, CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE-EN, PM-0004, PM-0005]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# Constraint registry: QQ official bot native face (0x14) client compatibility

This entry records platform constraints verified on real QQ clients for the QQ official bot face protocol. It applies to every change touching QQ inbound parsing, outbound rendering or protocol capability research. See [PM-0004](../postmortems/0004-native-face-pc-unusable.en.md) and [PM-0005](../postmortems/0005-qq-face-markdown-inline.en.md) for the full postmortems, and [R-004](../../rules/R-004-qq-face-text.en.md) for the outbound semantics rule.

## Constraint findings (2026-11-22 real device)

| ID | Finding | Impact |
|---|---|---|
| C-1 | Mobile QQ recognizes `0x14 + faceId` native faces only in plain-text `msg_type=0` | Do not assume other message types such as `msg_type=2` can carry `0x14` |
| C-2 | PC QQ does not recognize `0x14 + faceId` at all (tofu block or dropped) | Outbound must never send any `0x14` control character |
| C-3 | The official `<faceType>` tag renders literally on both mobile QQ and PC QQ | Outbound must never emit `<faceType>` tags |
| C-4 | The two clients differ; working on mobile does not mean it is platform-wide | Face and rich-media changes must be verified on both PC QQ and mobile QQ |
| C-5 | Historical real-device findings must not be overridden by community claims or single-client tests | Protocol capability research must check this registry and the related postmortems first |

## Permitted alternative path

1. The only outbound path for system faces is a single Markdown `msg_type=2` message with an inline QFace direct-link thumbnail; see [Constraint registry: QQ official Markdown inline faces](./qq-official-markdown-inline.en.md).
2. The outbound pipeline must strip `0x14`, `<faceType>`, `[face:N]` and half-formed `【表情` marks so the final payload never contains literal markup.
3. Historical log reading may keep `0x14` decoding, but it must not be used for outbound encoding.

## Change checklist

- When adding or changing QQ outbound encoding, tests must scan the final payload and assert it contains no `\x14`, `<faceType`, `【表情` or `[face:`.
- Protocol capability research must cite the current official documentation version and verification date, and check this registry first.
- Real-device acceptance records must include behavior on both PC QQ and mobile QQ.
