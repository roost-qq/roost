---
id: CONSTRAINT-QQ-OFFICIAL-FACE-PC
title: 约束台账：QQ 官方机器人原生小黄脸（0x14）客户端兼容性
lang: zh-CN
type: reference
status: active
updated: 2027-01-01
tags: [constraints, qq-official, face, real-device]
summary: 2026-11-22 真机结论：0x14+faceId 仅手机 QQ 纯文本 msg_type=0 可显示，PC QQ 完全不识别并显示豆腐块，官方 <faceType> 标签两端均原样显示；QQ 出站禁止发送 0x14 与 <faceType>。
related: [CONSTRAINT-QQ-OFFICIAL-FACE-PC-EN, CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE, PM-0004, PM-0005]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# 约束台账：QQ 官方机器人原生小黄脸（0x14）客户端兼容性

本条目记录已实测的 QQ 官方机器人表情协议平台约束，适用于所有涉及 QQ 入站解析、出站渲染与协议能力调研的变更。详细复盘见 [PM-0004](../postmortems/0004-native-face-pc-unusable.md) 与 [PM-0005](../postmortems/0005-qq-face-markdown-inline.md)，出站语义规则见 [R-004](../../rules/R-004-qq-face-text.md)。

## 约束结论（2026-11-22 真机）

| 编号 | 事实 | 影响 |
|---|---|---|
| C-1 | 手机 QQ 仅在纯文本 `msg_type=0` 下识别 `0x14 + faceId` 原生表情 | 不得假定 `msg_type=2` 等其他消息类型可携带 `0x14` |
| C-2 | PC QQ 完全不识别 `0x14 + faceId`（显示豆腐块或吞掉） | 出站禁止发送任何 `0x14` 控制字符 |
| C-3 | 官方 `<faceType>` 标签在手机 QQ 与 PC QQ 两端均原样显示 | 出站禁止输出 `<faceType>` 标签 |
| C-4 | 两端表现不一致，手机可用不代表平台通用 | 表情/富媒体类改动必须同时覆盖 PC QQ 与手机 QQ 真机验收 |
| C-5 | 历史真机结论不得被社区口径或单端实测覆盖 | 协议能力调研必须先核对本台账与相关复盘 |

## 允许的替代路径

1. 系统表情出站的唯一路径为单条 Markdown `msg_type=2` 消息内联 QFace 直链小图，详见 [约束台账：QQ 官方 Markdown 内联表情](./qq-official-markdown-inline.md)。
2. 出站管线必须清洗 `0x14`、`<faceType>`、`[face:N]` 与半截 `【表情` 标记，确保最终发送内容不含字面标记。
3. 历史日志读取可保留 `0x14` 解码能力，但不得再用于出站编码。

## 变更检查清单

- 新增或修改 QQ 出站编码时，测试必须扫描最终发送 payload，断言不含 `\x14`、`<faceType`、`【表情`、`[face:`。
- 协议能力调研必须引用官方文档当前版本与核对日期，并先核对本台账。
- 真机验收记录必须同时包含 PC QQ 与手机 QQ 的表现。
