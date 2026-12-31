<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ 官方表情语义规范化

## 编号

R-004

## 来源

复盘 `PM-0001`（001 交付与真机验证遗留；私聊回显将入站表情原始标记原样发回）与 `PM-0003`（任务 032 · QQ 官方表情语义解析与原生出站，2026-12-31 交付；本地 Ollama 模型复述 `[face:1]` 占位并原样发到 QQ）。

## 规则描述

QQ 官方平台的表情入站时表现为 `<faceType=...>` 原始文本串（例如 `<faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0=">`），并非独立的富媒体段。适配器归一化与上层渲染必须遵守以下语义与边界：

1. **faceType 语义分层**：`faceType=1` 为系统小黄脸，`faceId` 与协议码表同一 id 空间；`faceType=4/6`（表情包/超级表情）的 `faceId` 是另一 id 空间（可为 `"0"`），**禁止跨类型查表**（`faceId="0"` 不得误判为「惊讶」）。未知 `faceType` 给安全占位，不误用 faceType 数字当名称。
2. **ext 为权威名称**：`ext` 是 base64(JSON `{"text":"名称"}`) 的官方名称载荷，优先于按 id 查表；解码失败/超长（>512）/含控制字符或尖括号/非法 JSON/非字符串 text 一律拒绝取名且**不回显原始串**。
3. **协议码表**：系统小黄脸 `faceId↔名称` 表与别名表只存在于 `@roost/qq-face`（来源 NapCat 口径 + 本地入站样本校验，见该包 `table.ts` 头注释与许可归属），其他包不得内嵌 QQ 码表、`faceType` 语义或 `0x14` 编码。
4. **模型可见规范语法**：系统表情统一为 `【表情: 名称】`（全/半角冒号与空白容忍，支持别名），表情包统一为 `[表情包: 名称]`/`[表情包]`（仅上下文，不可发送）；禁止产生 `[face:<type>]` 旧占位；历史占位文本在适配器出站管线经 `@roost/face-markup` 的 `stripLegacyFacePlaceholders` 统一清除（归属：adapter 管线；如未来多平台复用可下沉为通用出站包装），测试锁定。
5. **出站原生编码**：`【表情: 名称】` 映射为 `String.fromCharCode(0x14, faceId)`（协议 `faceId`）；未知名称、表情包标记与半截标记直接丢弃不残留字面量；合法残留原始 `<faceType=...>` 转换为规范显示文本，畸形前缀丢弃。`0x14+faceId` 官方文档未作规定，按真机实测/社区口径（NapCat）实现，须真机复测确认。
6. **能力降级**：Markdown 或不支持控制字符的通道（`markdownSafe`）必须**剥离**表情标记而不注入 `0x14`；不支持原生表情的平台按其 codec 契约降级（emoji/纯文本剥离），核心（agent-core/agent-command/echo）只依赖平台中立契约（`@roost/sdk` FaceCodec、`@roost/face-markup`），不得引用平台实现。
7. **截断与空消息**：分片/截断不得切开 `【表情: ...】` 标记与 `0x14+码元` 码元对；清洗后内容为空的消息不得作为空消息发送（agent-command 丢弃、适配器发送层拒绝）。

新增其他平台的富媒体与表情字段时，同样须在适配器边界按其 codec 完成规范化与降级，不得依赖应用层逐处处理。

## 对应门禁 / 测试

适配器边界表情语义解析（含 ext 恶意输入矩阵）、出站 `0x14` 编码/Markdown 剥离/截断对保护/空内容拒绝由 032 落地（`packages/qq-face`、`packages/face-markup`、adapter/agent-core/agent-command/echo 单测与 qq-adapter-flow 端到端集成、第二平台假 codec 扩展测试）；分片标记保护由 agent-core `splitReply`/`truncateReply` 测试锁定；真机表情回显冒烟待主会话复测。

## 生效版本

0.1.0（立即生效；032 重写语义并闭环 PM-0003，真机冒烟待复测）。

## 状态

active

## 相关文档

`docs/postmortems/0001-qq-echo-legacy-gaps.md`、`docs/postmortems/0003-face-placeholder-leak.md`、`docs/adr/0002-official-qq-adapter.md`、`docs/conventions/boundaries.md`、`scenarios/README.md`。
