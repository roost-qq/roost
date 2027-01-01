---
id: CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE
title: 约束台账：QQ 官方 Markdown 内联表情渲染与尺寸
lang: zh-CN
type: reference
status: active
updated: 2027-01-01
tags: [constraints, qq-official, markdown, face, real-device]
summary: 2027-01-01 真机 spike 结论：msg_type=2 单条 Markdown 可内联 QFace 外链小图，图片语法 #宽px #高px 必填（缺失时手机端不渲染），PC 与手机渲染正常，默认尺寸 20px；出站唯一路径、无本地素材、无自动降级。
related: [CONSTRAINT-QQ-OFFICIAL-MARKDOWN-INLINE-EN, CONSTRAINT-QQ-OFFICIAL-FACE-PC, PM-0005, PM-0004]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# 约束台账：QQ 官方 Markdown 内联表情渲染与尺寸

本条目记录 QQ 官方机器人 Markdown 内联表情的渲染、语法与配置约束，适用于所有涉及 QQ 表情出站与消息渲染的变更。详细复盘与证据见 [PM-0005](../postmortems/0005-qq-face-markdown-inline.md)，出站语义规则见 [R-004](../../rules/R-004-qq-face-text.md)。

## 约束结论（2027-01-01 真机 spike）

| 编号 | 事实 | 影响 |
|---|---|---|
| M-1 | `msg_type=2` 单条 Markdown 消息内联 `![表情 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png)` 在 PC QQ 与手机 QQ 渲染正常 | 内联小图为系统表情唯一出站路径，私聊被动回复 HTTP 200 |
| M-2 | 图片语法 `![alt #宽px #高px](url)` 的尺寸后缀必填，缺尺寸时手机端不渲染 | 生成每个内联表情时必须同时写出宽高 |
| M-3 | `#14px`、`#16px` 真机偏小，默认尺寸由项目所有者拍板为 20px | `ROOST_QQ_FACE_IMAGE_SIZE` 默认 20，允许 8–32 整数，非法值按 002 拒绝 |
| M-4 | 直链图片无需额外配置消息 URL 白名单即可加载 | 不引入消息 URL 白名单运维配置 |
| M-5 | 2026-04-23 起群聊与单聊自定义 Markdown 对所有机器人开放（官方文档，核对日期 2027-01-01） | 无需模板申请流程 |
| M-6 | Markdown 消息仅填写 `markdown.content`，外层 `content` 不传或为空 | 发送载荷必须符合该结构 |
| M-7 | 出站由代码自动处理，模型只输出语义标记 `【表情: 名称】` | 模型不提供 URL、域名、尺寸或 Markdown 语法 |

## 唯一路径与禁止项

1. 含表情回复发送单条 `msg_type=2` 消息；纯文本回复仍走 `msg_type=0`。
2. Markdown 文本段必须全角转义 `［］（）＜＞`；表情 URL 仅由固定可信域名与校验后的数字 `faceId` 拼接。
3. 不下载、不缓存、不读取本地表情素材；不使用 `/files` 富媒体上传与 `msg_type=7` 独立图片消息。
4. 无自动降级：Markdown 发送失败按正常发送失败处理，不重试、不剥离标记、不静默成功；`ROOST_QQ_FACE_IMAGES=off` 是用户显式关闭（剥离标记走纯文本）。
5. 每个含表情回复占用且仅占用 1 次被动回复配额；表情包与超级表情出站时清洗丢弃。
