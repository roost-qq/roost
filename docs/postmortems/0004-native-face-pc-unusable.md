---
id: PM-0004
title: PM-0004 原生 0x14 表情在 PC QQ 不可用与图片表情出站修复复盘
lang: zh-CN
type: postmortem
status: active
updated: 2026-12-31
tags: [postmortem, qq-official, face, media-upload, degradation]
summary: 记录 032 引入的 0x14+faceId 原生表情出站在 PC QQ 显示豆腐块的真机缺陷：根因（未继承 2026-11-22 真机结论、未做 PC 端验收）、修复（移除 0x14，改走 QQ 官方富媒体 /files 上传 + msg_type=7 图片表情，按需下载与降级剥离）、失败降级矩阵与防复发（历史真机结论入调研清单、PC 端真机验收门禁）。
related: [PM-0003, R-004]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0004 原生 0x14 表情在 PC QQ 不可用与图片表情出站修复复盘

## 概述

任务 032 将 `【表情: 名称】` 出站编码为 `0x14 + faceId` 原生控制字符。真机复测（PC QQ 客户端）确认该编码不可用：手机 QQ 仅在纯文本 `msg_type=0` 下识别 `0x14+faceId`，PC QQ 完全不识别（显示豆腐块），官方 `<faceType>` 标签两端均原样显示。本复盘由任务 035（2026-12-31 交付）闭环：QQ 出站不再发送任何 `0x14`，系统表情改为通过 QQ 官方富媒体接口上传并按 `msg_type=7` 图片消息发送；图片不可用、上传失败或功能关闭时降级为剥离表情标记的纯文本。

## 1. 症状与复现

- 模型回复包含 `【表情: 幽灵】`（入站上下文中的规范语法）。
- 032 出站管线将其编码为 `String.fromCharCode(0x14, 187)` 并置于 `msg_type=0` 的 `content`。
- 手机 QQ 可显示小黄脸，PC QQ 显示豆腐块（或直接吞掉），同一消息在两端表现不一致。

## 2. 根因分析（5 Whys）

1. PC 端显示豆腐块 ← 出站发送了 `0x14+faceId` ← 032 把「手机 QQ 实测可用」当成平台通用结论。
2. 为什么误当通用结论 ← 任务 032 的调研清单只覆盖当前官方文档与 NapCat 口径，**没有继承 2026-11-22 已得出的真机结论**（手机 QQ 认但只认纯文本，PC QQ 完全不认）。
3. 为什么未在 PC 端验收 ← 032 的验收只在验收方安排「真机表情回显冒烟」，未把「PC 客户端显示正常、无豆腐块」列为合并前门禁。
4. 为什么没有安全替代路径 ← 当时未评估 QQ 官方机器人原生支持的富媒体能力（`/files` 上传 + `msg_type=7`），把「文本 API 不支持表情」误判为「无法发送图片表情」。
5. 为什么回退会泄漏字面量 ← 若只删除编码而不改管线，`【表情: 名称】`/`[face:N]`/原始 `<faceType=...>` 可能原样透传；必须由计划器统一清洗并安全降级。

**机制根因**：历史真机结论未进入后续任务调研清单 + 缺少 PC 端真机验收门禁 + 未利用平台已有的富媒体能力。

## 3. 时间线与证据

| 时间 | 事件 |
|---|---|
| 2026-11-22 | 真机结论：`0x14+faceId` 手机 QQ 可用（仅 `msg_type=0`）、PC QQ 完全不认；官方 `<faceType>` 标签两端原样显示 |
| 2026-12-31 | 任务 032 落地 0x14 编码与 R-004，未继承上述结论，PC 端未验收 |
| 2026-12-31 | 主人 PC 端复测确认 0x14 不可用，决定不再做原生小黄脸；下发任务 035 改走图片表情出站 |
| 2026-12-31 | 035 核对官方富媒体文档（`/files`、`msg_type=7`、被动回复 5 次配额）与 QFace 图源，落地图片出站、按需下载与降级，并新增 61 条离线测试 |

## 4. 修复语义

1. **彻底移除 `0x14` 出站**：`@roost/qq-face` 的 `qqFaceCodec` 不再声明原生表情（`supportsNativeFaces: false`），`renderOutbound`/`encodeFaceMarks` 仅剥离标记；`decodeFaceChars` 仅保留用于读取历史日志。`planFaceOutbound` 把不可信文本规划为有序文本/表情片段（规范标记、别名、全/半角冒号、空白容忍；未知名称、表情包、半截标记、裸 `【表情】`、遗留 `[face:N]`、原始 `<faceType=...>` 清洗；控制字符与孤立代理项安全），绝不输出字面标记或 `0x14`。
2. **图片表情出站**：`@roost/qq-media` 新增 QQ 富媒体上传客户端（`POST /v2/groups/{group_openid}/files` 与 `/v2/users/{openid}/files`，`file_type=1`、`file_data` base64、`file_name`、`srv_send_msg=false`）与上传缓存（内容哈希、按场景+目标隔离、有界 LRU、按返回 `ttl` 过期、并发去重）；发送按文档顺序拆分为 `msg_type:0` 文本与 `msg_type:7`（`media:{file_info}`，`content:" "`）图片，`msg_seq` 递增并占用被动回复 5 次配额。
3. **素材按需获取**：本地目录覆盖（`ROOST_QQ_FACE_IMAGE_DIR` 的 `<faceId>.png/.jpg`）→ `dataDir/qq-face-images` 磁盘缓存 → 白名单 https 下载（`koishi.js.org`/`qzonestyle.gtimg.cn`，QFace `assets/qq_emoji/<faceId>/png/<faceId>.png`，128×128）。下载有超时、≤512KB、≤2048px、PNG/JPEG 魔数与 content-type 一致、重定向域名校验、原子落盘、磁盘缓存上限与失败负缓存；腾讯图片不随仓库或发布物分发。
4. **安全降级**：`ROOST_QQ_FACE_IMAGES=off`、图片不可用/下载超时/非图片/超限、上传失败/畸形响应、图片发送失败均降级为剥离表情标记的纯文本（相邻文本合并为一条），不丢正文；纯表情且全部图片不可用时拒绝发送空消息；markdown 通道只剥离不发图片。
5. **配置与可观测**：`ROOST_QQ_FACE_IMAGES`（`auto` 默认 / `off`）与 `ROOST_QQ_FACE_IMAGE_DIR` 进入 runtime 白名单与脱敏摘要；关闭后除 QQ API 外不发任何网络请求。

## 5. 失败降级矩阵

| 失败点 | 行为 | 配额/msg_seq | 测试 |
|---|---|---|---|
| 关闭图片出站 | 剥离全部表情标记，单条 `msg_type=0` | 正常占用 1 次 | `faceImages off ...`、sender markdown/disabled |
| 无图/404/负缓存 | 剥离表情，文本保留（合并为一条） | 仅文本占用 | `404 responses ...`、sender degrade |
| 下载超时/非 2xx/非图片/HTML 伪装/超大小/外域重定向 | 丢弃该表情，文本保留 | 仅成功分片占用 | `times out ...`、`rejects non-image ...`、`follows redirects ...`、`enforces the byte cap ...` |
| 上传失败/429/5xx/畸形响应/缺 `file_info` | 丢弃该表情，文本保留；不重试；日志脱敏 | 仅成功分片占用 | `upload failures ...`、`malformed upload ...`、adapter upload failure |
| 图片发送失败 | 跳过该图片继续后续文本 | 该分片释放名额，后续 `msg_seq` 继续递增 | `sender keeps going when an image send fails ...` |
| 超 5 次配额/配额竞争 | 按剩余配额裁剪图片（文本优先），不足时降级为单条纯文本（配额耗尽时主动消息） | 不超发 | `sender caps parts ...`、`falls back to a proactive ...`、`concurrent quota reservation race ...` |
| 纯表情且无可用图 | 拒绝发送空消息 | 不占配额 | `sender rejects pure-face ...` |

## 6. 防复发

- **历史真机结论纳入调研清单**：任何涉及 QQ 客户端显示/协议能力的任务，开工前必须核对历史真机结论（含本复盘与 PM-0003）与官方文档，不得以社区口径覆盖已实测结论。
- **PC 端真机验收门禁**：表情/富媒体出站类改动的真机验收必须同时覆盖 PC QQ 与手机 QQ，记录「图片表情正常显示、无豆腐块、无字面 `【表情`/`[face:`/`<faceType`/`0x14`」证据后才可关闭。
- **测试锁定**：扫描所有出站 payload 与最终发送内容不得包含 `\x14`、`【表情`、`[face:`、`<faceType`；负向矩阵覆盖下载/上传/配额/降级/路径安全（61 条新增离线测试）。
- **规则更新**：R-004 第 5 条重写为「不再发送 `0x14`，系统表情走媒体图片 + 安全降级」，入站语义与码表归属保持不变。

## 7. 遗留项

- 真实 QQ 私聊/群 @ + 本地 Ollama 真机验收（PC 端图片表情显示、无图/关闭时纯文本）由维护者在合并后执行。
- 官方文档将 `/files` 的 `file_data` 标注为「暂未支持」，本次按本地参考实现（`douluo/bot/src/api.js` 线上使用）采用 base64 直传 + `file_name`；真机验收需重点确认上传成功。
- 部分旧/超级表情在 QFace 无图（返回 404）时自动降级为纯文本；表情包/超级表情仍不出站。
