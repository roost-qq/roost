---
id: PM-0005
title: PM-0005 表情出站 UX 否决与 Markdown 内联小图直链重构复盘
lang: zh-CN
type: postmortem
status: active
updated: 2027-01-01
tags: [postmortem, qq-official, face, markdown, no-degradation]
summary: 记录 035 富媒体图片表情出站（msg_type=7 独立大图）真机 UX 被主人否决后的最终重构：QQ 表情出站唯一路径改为单条 msg_type=2 Markdown 消息内联 `![表情 #Npx #Npx](QFace 直链)`（默认 20px、代码自动、模型只出语义标记）、移除本地素材/下载/缓存/上传/删除链路与全部自动降级、发送失败按正常失败处理；含 2027-01-01 真机 spike 证据、威胁模型负向矩阵、防复发门禁。
related: [PM-0003, PM-0004, R-004]
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0005 表情出站 UX 否决与 Markdown 内联小图直链重构复盘

## 概述

035 交付的富媒体图片表情出站（`/files` 上传 + `msg_type=7`）真机功能全部可用，但表情被拆成**独立大图消息**，与文本不在同一条消息内，主人于 2026-12-31 真机复测后否决该 UX。043 按主人拍板的最终方案重构：QQ 表情出站**唯一路径** = 单条 Markdown `msg_type=2` 消息内联 14–32px（默认 20px）QFace 直链小图，代码自动处理，模型只输出语义标记 `【表情: 名称】`；同时**彻底移除** 035 引入的本地表情素材/下载/缓存/上传/删除链路与全部自动降级。本复盘于 2027-01-01 关闭。

## 时间线与主人决策

1. **2026-12-31**：035 真机验证通过（入站/来源上下文/模型回复/上传/发送均成功），但表情为独立大图消息；主人否决 UX，定方案：内联文字、Markdown+图片、代码自动不让 AI 判断、优先直链、消息 URL 配置白名单不用管、**去掉降级、不在本地存一套表情**。
2. **2027-01-01 spike（真机，主人自测）**：独立一次性脚本以测试机器人发送 `msg_type=2`（`markdown.content`，外层 `content` 不传）+ `![微笑 #Npx #Npx](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)`，私聊被动回复 HTTP 200 回执两次；`#14px`/`#16px` 主人反馈偏小，**主人拍板默认 20px**（覆盖原定 14px，属主人明确要求），PC 与手机 QQ 渲染确认正常。QFace 直链样本（faceId 14/187）只读 GET 复核 `200 image/png`。
3. **2027-01-01**：043 实现落地（本任务），官方文档复核确认 2026-04-23 起群/单聊自定义 Markdown 对所有机器人开放、`content` 必须为空、图片语法 `![alt #宽px #高px](url)`（缺尺寸手机端不渲染，与 2026-11-22 真机结论一致）。

## 根因与教训

- **UX 验收缺口**：035 验收只覆盖「发送成功」功能面，未把「表情与文本同条、小尺寸内联」列入真机验收标准；复盘要求表情类交付的真机验收必须包含消息形态（分条/内联/尺寸）。
- **能力调研时效**：官方 Markdown 能力 2026-04-23 起全量开放（无需模板申请），035 调研时仍按旧口径规避；后续协议能力调研须以官方文档当前版本为准并记录 URL/日期。

## 最终方案（实现要点）

1. **唯一路径**：含表情回复 → 单条 `msg_type=2`，`markdown.content` 由代码确定性生成（文本段 markdown 全角转义 `［］（）＜＞`，表情段内联 `![规范名 #Npx #Npx](https://koishi.js.org/QFace/assets/qq_emoji/<faceId>/png/<faceId>.png)`），外层 `content` 不传；纯文本回复仍走 `msg_type=0`。URL 仅由固定可信域名 + 校验后数字 `faceId` 拼接，模型/外部输入永不提供 URL/域名。
2. **尺寸配置**：`ROOST_QQ_FACE_IMAGE_SIZE`（整数 8–32，默认 20 = 主人 2027-01-01 真机拍板；非法值 `002`/浮点/越界/非数字 002 拒绝），runtime 白名单、摘要可见（`qqFaceImageSize`）、adapter/发送层双重 fail-closed 校验。
3. **无本地素材、无网络**：出站不下载/缓存/读写任何表情图片；`ROOST_QQ_FACE_IMAGE_DIR` 从 allowlist 移除且设为未知变量拒绝；`/files` 上传方法、`QQMediaUploader`、face-image/cache/download 模块全部删除；测试断言 fetch/fs 未被表情路径调用。
4. **无降级**：Markdown 发送失败 = 正常发送失败（错误可读、脱敏、预留槽位释放、不重试、不剥离重发、不静默成功）；`ROOST_QQ_FACE_IMAGES=off` 为用户显式关闭（剥离标记纯文本），非自动降级。
5. **配额**：含表情回复占且仅占 1 次被动回复（一次 `msg_id`/`msg_seq`），自动/显式共享额度（041 语义保持）；额度耗尽转主动发送属配额语义而非表情降级。

## 防复发

- R-004 出站条款改写为「Markdown 内联小图直链、代码自动、无本地素材、无降级」并锁定负向矩阵（注入转义、尺寸拒绝、无 fetch/fs、失败不重发、单槽配额）。
- 真机验收清单新增「消息形态」维度；协议能力调研必须引用官方文档当前版本与日期。
- CodeScene/门禁全绿后才可交付；改坏实证（恢复降级、尺寸改默认、放行注入、恢复本地下载、失败静默）均须击穿对应新测试。

## 相关

`R-004`、`PM-0003`、`PM-0004`、`handoff-roost/043-qq-face-markdown-inline/report.md`、官方文档 `bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html`（核对日期 2027-01-01）。
