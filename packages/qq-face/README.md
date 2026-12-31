---
id: PKG-QQ-FACE
title: "@roost/qq-face QQ 官方表情语义与出站规划"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [qq-official, face, codec, planner]
summary: QQ 系统表情码表与别名、入站 <faceType=...> 归一化、出站 planFaceOutbound 有序片段规划（不再编码 0x14）、表情图 URL 映射与版权说明；零二进制、无全局状态。
related: [PKG-QQ-FACE-EN, PKG-QQ-MEDIA, R-004]
---

# @roost/qq-face

## 用途

`@roost/qq-face` 是 QQ 官方表情语义的平台包（`FaceCodec` 实现与纯函数规划器）。它只包含 QQ 协议 `faceId↔名称` 事实数据、入站 `<faceType=...>` 归一化、出站表情片段规划与表情图 URL 映射；不包含二进制图片、不访问网络、不持有全局状态。

## 数据来源与版权

- **码表**：`src/table.ts` 的 `QQ_FACE_TABLE`/`QQ_FACE_ALIASES` 为协议 `faceId ↔ 当前官方名称` 的事实映射，口径来自 NapCatQQ `lib/face.js`（该仓库已于 2026-11-12 归档）并用 21 条真实入站 `<faceType=1,faceId,ext>` 样本逐条校验（含 481/489/496/498 补充）；仅移植事实数据，未复制上游代码。别名（`强→赞`、`大兵→悠闲`、`NO→不`、`OK→好`、`弱→踩`、`骚扰→戳一戳`、`中！→中!`）解析到同一 `faceId`。
- **表情图**：图片来自腾讯官方，**不随仓库或发布物分发**。`faceImageUrl({ faceId })` 按 QFace 约定（`emojiId` 即协议 `faceId`）构造 `https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png`（128×128，无需索引文件）；`faceImageFileName({ faceId, mime })` 给出本地/缓存文件名 `<faceId>.png` / `<faceId>.jpg`（纯数字，天然无路径穿越）。下载与缓存由 `@roost/qq-media` 按需完成，白名单域名见 `QQ_FACE_IMAGE_ALLOWED_HOSTS`（`koishi.js.org`、`qzonestyle.gtimg.cn`）。

## 入站语义

- `<faceType=1,faceId="…",ext="…">` 归一化为 `kind:"system"`：`ext`（base64 JSON `{"text":名称}`，≤512 字符、严格字符集 ≤12 字）为权威名称，缺失时按 `faceId` 查表，仍未知安全占位 `【表情】`；`faceType=4/6` 为 `kind:"sticker"`，仅从 `ext` 取名（`[表情包: 名称]`/`[表情包]`），绝不查小黄脸表；未知/畸形 `faceType` 为 `kind:"unknown"`（`[表情]`）。`ext` 非法/超长/含控制字符、尖括号/方括号/`【】` 等标记保留分隔符、行/段分隔符、双向文本控制符或零宽/不可见字符时拒绝取名（系统表情与表情包名统一安全字符集策略），降级为安全占位（`【表情】`/`[表情包]`）且不回显原始串。
- `parseContentSegments`/`replaceFaceMarkers` 解析原始 `<faceType=...>` 标签（支持单/双引号、引号内逗号、转义引号与任意属性顺序）；未闭合或畸形标签在入站保留为文本，在出站被清洗。

## 出站语义（不再编码 `0x14`）

- `planFaceOutbound({ text } | string)` 返回有序片段 `{kind:"text", text}` / `{kind:"face", name, faceId}`：规范 `【表情: 名称】`（全/半角冒号、空白容忍、别名解析为规范名）、相邻文本合并、纯空白文本丢弃；未知名称、表情包标记、半截标记、裸 `【表情】`、遗留 `[face:N]`、原始 `<faceType=...>`（合法系统表情转为表情片段，畸形丢弃）全部清洗，绝不输出字面标记；`sanitizeOutboundText` 去除 C0/C1 控制字符（保留 `\n`/`\t`，`\r\n` 归一为 `\n`）并把孤立代理项替换为 U+FFFD。
- `qqFaceCodec`：`supportsNativeFaces: false`、`markdownSafe: false`；`renderOutbound`/`stripFaceMarks` 只剥离表情标记（含裸 `【表情】`），不产生任何 `0x14` 控制字符；`encodeFaceMarks` 保留为兼容别名（同样只剥离）。`QQ_FACE_ENCODE_PREFIX = 0x14` 仅为测试断言保留，不参与出站。
- `decodeFaceChars` 仅用于读取历史 `0x14+faceId` 日志（未知 id 保留原样）。

## 导出摘要

表情语义：`QQ_FACE_TABLE`、`QQ_FACE_ALIASES`、`QQ_FACE_NAME_MAX`、`faceIdByName`、`faceNameById`、`systemFaceNameFromExt`、`stickerFaceNameFromExt`、`normalizeFaceTag`、`parseContentSegments`、`replaceFaceMarkers`、`planFaceOutbound`、`sanitizeOutboundText`、`faceImageUrl`、`faceImageFileName`、`QQ_FACE_IMAGE_ALLOWED_HOSTS`、`QQ_FACE_IMAGE_MAX_ID`、`encodeFaceMarks`、`stripAllFaceMarks`、`decodeFaceChars`、`qqFaceCodec`。

共享 QQ 媒体辅助（供 `@roost/qq-media` 使用，同包避免重复与越界）：`toQQPayload`、`planQQOutboundParts`、`planQQOutboundFromText`、`buildQQPartPayload`、`QQ_OFFICIAL_CAPABILITIES`、`replaceLoneSurrogates`、`truncateWellFormed`、`sanitizeSummary`、`base64Encode`、`sha256Hex`、`validateImageBytes`、`createNodeMediaFs` 及对应类型（`QQOutboundPart`、`ImageMime`、`MediaFs` 等）。

## 测试

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-face/test/*.test.mjs
```

覆盖码表/别名、`ext` 恶意输入矩阵、faceType 分层、原始标签解析、`planFaceOutbound` 正常/未知/半截/大量连续表情/控制字符/孤立代理项、URL 与文件名映射、`qqFaceCodec` 不再编码 `0x14`。
