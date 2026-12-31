---
id: PM-0004-EN
title: PM-0004 Native 0x14 faces unusable on PC QQ and the image-face outbound fix
lang: en
type: postmortem
status: active
updated: 2026-12-31
tags: [postmortem, qq-official, face, media-upload, degradation]
summary: Registers the real-device defect introduced by 032 where 0x14+faceId native faces render as tofu on PC QQ: root causes (the 2026-11-22 real-device conclusion was not inherited, no PC acceptance gate), the fix (remove 0x14, use official rich-media /files upload + msg_type=7 image faces with on-demand assets and stripping fallback), the degradation matrix and recurrence prevention (historical device conclusions in the research checklist, PC real-device acceptance gate).
related: [PM-0003, R-004]
translationOf: PM-0004
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0004 Native 0x14 faces unusable on PC QQ and the image-face outbound fix

## Overview

Task 032 encoded `【表情: 名称】` outbound markup as `0x14 + faceId` native control characters. Real-device re-testing on the PC QQ client showed this is unusable: mobile QQ recognizes `0x14+faceId` only inside plain-text `msg_type=0`, while PC QQ does not recognize it at all (tofu boxes), and the official `<faceType>` tag renders verbatim on both clients. This postmortem is closed by task 035 (delivered 2026-12-31): QQ outbound never emits `0x14`; system faces are uploaded through the official rich-media API and sent as `msg_type=7` image messages; when images are unavailable, upload fails or the feature is disabled, the output degrades to plain text with face marks stripped.

## 1. Symptom and reproduction

- A model reply contains `【表情: 幽灵】` (canonical syntax from inbound context).
- The 032 outbound pipeline encodes it as `String.fromCharCode(0x14, 187)` inside `msg_type=0` `content`.
- Mobile QQ shows the yellow face; PC QQ shows tofu (or drops it), so the same message renders differently across clients.

## 2. Root cause analysis (5 Whys)

1. PC shows tofu ← outbound sent `0x14+faceId` ← 032 treated "works on mobile QQ" as a platform-wide conclusion.
2. Why treated as platform-wide ← the 032 research checklist covered current official docs and the NapCat convention but **did not inherit the 2026-11-22 real-device conclusion** (mobile QQ recognizes it only in plain text; PC QQ does not recognize it at all).
3. Why no PC acceptance ← 032 left the real-device face echo smoke test to the reviewers without making "PC client displays correctly, no tofu" a pre-merge gate.
4. Why no safe alternative ← the official rich-media capability (`/files` upload + `msg_type=7`) was not evaluated; "the text API does not support faces" was misread as "image faces cannot be sent".
5. Why a naive removal would leak literals ← deleting the encoder alone could pass `【表情: 名称】`/`[face:N]`/raw `<faceType=...>` through verbatim; the planner must clean everything and degrade safely.

**Mechanism root causes**: historical real-device conclusions missing from later research checklists + no PC real-device acceptance gate + unused platform rich-media capability.

## 3. Timeline and evidence

| Time | Event |
|---|---|
| 2026-11-22 | Real-device conclusion: `0x14+faceId` works on mobile QQ (plain `msg_type=0` only) and not on PC QQ; official `<faceType>` tags render verbatim on both |
| 2026-12-31 | Task 032 lands 0x14 encoding and R-004 without inheriting that conclusion or verifying on PC |
| 2026-12-31 | Owner PC re-test confirms 0x14 is unusable; decision to stop native yellow-face work and issue task 035 for image-face outbound |
| 2026-12-31 | 035 reviews official rich-media docs (`/files`, `msg_type=7`, 5-reply passive quota) and the QFace asset source; lands image outbound, on-demand download and degradation with 61 new offline tests |

## 4. Fix semantics

1. **Remove `0x14` outbound entirely**: `@roost/qq-face`'s `qqFaceCodec` no longer declares native faces (`supportsNativeFaces: false`); `renderOutbound`/`encodeFaceMarks` only strip marks; `decodeFaceChars` remains for reading legacy logs only. `planFaceOutbound` turns untrusted text into ordered text/face segments (canonical marks, aliases, full/half-width colon, whitespace; unknown names, stickers, truncated tails, bare `【表情】`, legacy `[face:N]` and raw `<faceType=...>` are cleaned; control characters and lone surrogates are sanitized) and never emits literal markup or `0x14`.
2. **Image-face outbound**: `@roost/qq-media` adds a QQ rich-media upload client (`POST /v2/groups/{group_openid}/files` and `/v2/users/{openid}/files`, `file_type=1`, base64 `file_data`, `file_name`, `srv_send_msg=false`) with an upload cache (content hash, per scene+target key, bounded LRU, server `ttl` expiry, in-flight dedup). Sending splits into ordered `msg_type:0` text and `msg_type:7` (`media:{file_info}`, `content:" "`) image parts with incrementing `msg_seq` and the 5-reply passive quota.
3. **On-demand assets**: local directory override (`ROOST_QQ_FACE_IMAGE_DIR` `<faceId>.png/.jpg`) → `dataDir/qq-face-images` disk cache → whitelisted https download (`koishi.js.org`/`qzonestyle.gtimg.cn`, QFace `assets/qq_emoji/<faceId>/png/<faceId>.png`, 128×128). Downloads are bounded (timeout, ≤512KB, ≤2048px, PNG/JPEG magic and matching content-type, redirect host whitelist, atomic write, disk cache bounds, short negative cache); Tencent images are never bundled with the repository or release artifacts.
4. **Safe degradation**: `ROOST_QQ_FACE_IMAGES=off`, unavailable/timed-out/non-image/oversized assets, upload failures/malformed responses and image send failures degrade to plain text with face marks stripped (adjacent text merges into one message) without losing body text; pure-face messages with no available image are rejected (no empty message); markdown channels strip without images.
5. **Configuration and observability**: `ROOST_QQ_FACE_IMAGES` (`auto` default / `off`) and `ROOST_QQ_FACE_IMAGE_DIR` are in the runtime allowlist and redacted summary; when off, no network request other than QQ API is made.

## 5. Degradation matrix

| Failure point | Behavior | Quota / msg_seq | Test |
|---|---|---|---|
| Image outbound disabled | Strip all face marks, single `msg_type=0` | Normal single slot | `faceImages off ...`, sender markdown/disabled |
| Missing image / 404 / negative cache | Strip face, keep text (merged) | Only text consumes quota | `404 responses ...`, sender degrade |
| Download timeout / non-2xx / non-image / HTML disguise / oversize / off-host redirect | Drop that face, keep text | Only successful parts consume | `times out ...`, `rejects non-image ...`, `follows redirects ...`, `enforces the byte cap ...` |
| Upload failure / 429 / 5xx / malformed / missing `file_info` | Drop that face, keep text; no retry; redacted logs | Only successful parts consume | `upload failures ...`, `malformed upload ...`, adapter upload failure |
| Image send failure | Skip image, continue following text | Release that slot; later `msg_seq` continues | `sender keeps going when an image send fails ...` |
| Quota exceeded / reservation race | Trim images by remaining quota (text first), fall back to one plain text (proactive when exhausted) | Never exceeds 5 | `sender caps parts ...`, `falls back to a proactive ...`, `concurrent quota reservation race ...` |
| Pure face with no available image | Reject empty message | No quota consumed | `sender rejects pure-face ...` |

## 6. Recurrence prevention

- **Historical device conclusions in the research checklist**: any task touching QQ client rendering/protocol capability must review prior real-device conclusions (including this postmortem and PM-0003) and official docs; community conventions must not override measured results.
- **PC real-device acceptance gate**: face/rich-media outbound changes must be verified on both PC QQ and mobile QQ, with evidence that image faces render normally and no tofu/literal `【表情`/`[face:`/`<faceType`/`0x14` appears, before closing.
- **Test locking**: scan every outbound payload and final send for `\x14`, `【表情`, `[face:` and `<faceType`; negative matrix covers download/upload/quota/degradation/path safety (61 new offline tests).
- **Rule update**: R-004 item 5 is rewritten as "no more `0x14`; system faces go through media images + safe degradation", keeping inbound semantics and code-table ownership unchanged.

## 7. Remaining items

- Real-device acceptance with a real QQ C2C/group @ bot + local Ollama (PC image face display, plain text when images are unavailable/disabled) is executed by maintainers after merge.
- Official docs mark `/files` `file_data` as "not yet supported"; this task follows the local reference implementation (`douluo/bot/src/api.js`, used in production) with base64 direct upload + `file_name`; real-device acceptance must confirm the upload path.
- Some old/super faces have no QFace image (404) and degrade to plain text; stickers/super faces remain non-sendable.
