---
id: PM-0003
title: PM-0003 表情占位泄漏与 QQ 表情语义修复复盘
lang: zh-CN
type: postmortem
status: active
updated: 2026-12-31
tags: [postmortem, qq-official, face, model-output, boundaries]
summary: 记录 032 任务闭环的表情占位泄漏缺陷：本地 Ollama 模型复述旧 `[face:1]` 占位并原样发到 QQ；根因（占位可学习、faceType 语义混淆、跨平台语义写死在核心）、修复分层（face-markup/qq-face/FaceCodec）、规则 R-004 更新与防复发测试。
related: [PM-0001, PM-0003, R-004]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0003 表情占位泄漏与 QQ 表情语义修复复盘

## 概述

真机联调（本地 Ollama `roost-probe` + 真实 QQ 测试机器人）发现：入站 QQ 系统表情被 024 管线渲染为 `[face:1]` 占位文本进入模型上下文，本地小模型把 `[face:1]` 当普通文本复述，回复合并经 adapter 出站，QQ 客户端收到字面 `[face:1]` 而非真实表情。本复盘由任务 032（QQ 官方表情语义解析与原生出站，2026-12-31 交付）闭环，登记根因、修复分层与防复发机制；修复实现见 `rules/R-004-qq-face-text.md`、`packages/face-markup`、`packages/qq-face`。

## 1. 症状与复现

- 群/私聊向机器人发送系统表情（如幽灵 `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">`）。
- 模型上下文出现 `[face:1]` 字面文本（旧占位 `[face:<faceType>]`）。
- 模型回复复述 `[face:1]`；该文本经 `toQQPayload` 清洗原样进入 `content`，QQ 客户端显示 `[face:1]` 文本。
- 次要症状：表情包（`faceType=4/6`）消息在历史中误标为小黄脸（`faceId="0"` 命中「惊讶」），误导模型回复。

## 2. 根因分析（5 Whys）

1. 客户端显示 `[face:1]` ← 模型输出了 `[face:1]` ← 模型从历史/上下文学到了该占位 ← **占位是可学习的普通文本**，而 agent-command 把 face 段渲染为 `[face:<faceType>]` 注入 prompt。
2. 为什么用数字占位 ← 024 实现时把「表情」当作一个无语义的占位类型，未区分系统小黄脸与表情包的 id 空间，也没有可发送的规范语法。
3. 为什么没有规范语法 ← 出站编码（`0x14+faceId`）与入站解析分属不同层，中间没有统一的「模型可见语法」契约；出站只做清洗不做编码。
4. 为什么表情包误判 ← inbound/outbound 直接拿 `faceId` 查小黄脸表，未按 `faceType` 分层（`faceId` 跨类型不可比）。
5. 为什么分层缺失 ← QQ 专属语义（码表、`0x14`、`faceType`）散落在通用核心与 adapter 之间，无平台中立契约；未来平台无法按各自能力降级。

**机制根因**：平台专属语义写进通用核心 + 模型可见占位可被学习 + 出站只清洗不编码。

## 3. 时间线与证据

| 时间 | 事件 |
|---|---|
| 2026-12-30 | 主会话真机联调发现 `[face:1]` 文本直达 QQ 客户端；下发任务 032（QQ 官方表情语义解析与原生出站） |
| 2026-12-31 | 核对官方文档（消息发送 API、msg_type、被动回复限制；`<faceType>` 标记与 `0x14+faceId` 官方文档未规定）与 NapCat 口径码表 |
| 2026-12-31 | 032 落地分层修复与 41 条新测试；`pnpm test` 673/673 通过（真机日志摘要已脱敏：入站 content 含 `<faceType=1,faceId="187",ext=…>`，出站 content 为 `…0x14 0xBB…`，无正文留存） |

## 4. 修复语义

1. **入站**：`<faceType=...>` 结构化解析后经 `@roost/qq-face` 归一化为 `kind`/`name`/`display` face 段；`faceType=1` 以 `ext` 官方名为权威、缺省按 `faceId` 查表、未知给 `【表情】`；`faceType=4/6` 仅取 `ext` 名（`[表情包: 名称]`/`[表情包]`），绝不查小黄脸表；未知 `faceType` 安全占位 `[表情]`；`ext` 恶意输入（超长/非 JSON/控制字符/尖括号/非 UTF-8）拒绝取名且不回显。
2. **模型语法**：核心统一渲染 `【表情: 名称】`/`[表情包: 名称]`；彻底移除 `[face:<type>]` 占位；`DEFAULT_SYSTEM_PROMPT` 增补一句语法说明（可配置覆盖）。
3. **出站**：注入式 `FaceCodec` 把 `【表情: 名称】` 编码为 `0x14+faceId`（协议 id，含别名、全/半角冒号）；未知/表情包/半截丢弃；残留原始 `<faceType=...>` 转规范文本、畸形丢弃；旧 `[face:N]` 在适配器出站管线经 `stripLegacyFacePlaceholders` 统一清除（如未来多平台复用可下沉为通用包装）；`markdownSafe` 通道剥离；截断保护 `0x14` 码元对；清洗后空内容在发送层拒绝。
4. **分层**：`@roost/sdk` 增量契约（`FaceKind`/`NormalizedFaceSegment`/`FaceCodec`/`CANONICAL_FACE_MARKS`）；`@roost/face-markup` 平台中立语法与 fallback codec；`@roost/qq-face` QQ 码表与 codec；核心只依赖中立契约，无 QQ 硬编码（第二平台假 codec 测试佐证）。

## 5. 防复发与测试

- 回归矩阵：`qq-face` 18+ 测试（ext 恶意矩阵、faceType 分层、编码/解码幂等）、`face-markup` 12 测试（语法/剥离/范围扫描/第二平台假 codec）、adapter 12 测试（编码/剥离/markdown/截断/空内容）、agent-core 分片/截断标记保护、qq-adapter-flow 端到端（入站表情→模型→出站 0x14）。
- 「改坏实证」：恢复 `[face:1]` 占位 / 表情包查小黄脸表 / 未知名称透传 / `0x14` 截断切开 / markdown 未剥离，均导致对应测试失败后还原（见 032 报告 §改坏实证）。
- 规则更新：R-004 重写为七条语义边界；真机复测（客户端显示真实表情、无 `[face:1]`/原始标记文本）由主会话执行。

## 6. 遗留项

- `0x14+faceId` 官方文档未规定，需真机复测确认；表情包/富媒体出站官方不支持，仅上下文标记/剥离。
- 其它平台 codec 仅有契约验证（face-markup 假 codec），未实现真实平台。
- NapCatQQ 仓库已于 2026-11-12 归档（`105f38e`），face.js 历史文件不可达；码表以本地样本校验为准并需随官方更新核对。
