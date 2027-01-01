---
id: CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE-EN
title: "Constraint registry: QQ official Markdown inline face rendering and sizing"
lang: en
type: reference
status: active
updated: 2027-01-01
tags: [constraints, qq-official, markdown, face, real-device]
summary: "2027-01-01 real-device spike findings: a single msg_type=2 Markdown message can inline a QFace external thumbnail, the image syntax requires #widthpx #heightpx (mobile QQ does not render without them), PC and mobile render correctly, and the default size is 20px; single outbound path, no local assets, no automatic degradation."
translationOf: CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE
related: [CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE, CONSTRAINT-QQ-OFFICIAL-FACE-PC-EN, PM-0005, PM-0004]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# Constraint registry: QQ official Markdown inline face rendering and sizing

This entry records rendering, syntax and configuration constraints for QQ official bot Markdown inline faces. It applies to every change touching QQ face outbound delivery and message rendering. See [PM-0005](../postmortems/0005-qq-face-markdown-inline.en.md) for the full postmortem and evidence, and [R-004](../../rules/R-004-qq-face-text.en.md) for the outbound semantics rule.

## Constraint findings (2027-01-01 real-device spike)

| ID | Finding | Impact |
|---|---|---|
| M-1 | A single `msg_type=2` Markdown message inlining `![表情 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png)` renders correctly on PC QQ and mobile QQ | Inline thumbnail is the only outbound path for system faces; private passive reply returned HTTP 200 |
| M-2 | The image syntax `![alt #widthpx #heightpx](url)` requires the size suffix; mobile QQ does not render without it | Every inline face must emit both width and height |
| M-3 | `#14px` and `#16px` are too small on real devices; the project owner decided the default is 20px | `ROOST_QQ_FACE_IMAGE_SIZE` defaults to 20, accepts integers 8–32, and rejects invalid values with 002 |
| M-4 | Direct-link images load without any extra message URL allowlist configuration | Do not introduce a message URL allowlist operational setting |
| M-5 | Since 2026-04-23 custom Markdown is available to all bots in group and private chats (official documentation, checked 2027-01-01) | No template application process is needed |
| M-6 | Markdown messages populate only `markdown.content`; the outer `content` is omitted or empty | Outbound payloads must follow this shape |
| M-7 | Outbound is handled automatically by code; the model only emits the semantic marker `【表情: 名称】` | The model never supplies URLs, domains, sizes or Markdown syntax |

## Single path and prohibitions

1. Replies containing faces send a single `msg_type=2` message; plain-text replies still use `msg_type=0`.
2. Markdown text segments must full-width escape `［］（）＜＞`; face URLs concatenate only a fixed trusted domain with a validated numeric `faceId`.
3. Do not download, cache or read local face assets; do not use `/files` rich-media uploads or `msg_type=7` standalone image messages.
4. No automatic degradation: a failed Markdown send is a normal send failure — no retry, no stripping markers, no silent success; `ROOST_QQ_FACE_IMAGES=off` is an explicit user opt-out (strip markers and send plain text).
5. Each face-containing reply consumes exactly one passive reply quota slot; stickers and super faces are stripped and dropped from outbound content.
