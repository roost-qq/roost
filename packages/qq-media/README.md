---
id: PKG-QQ-MEDIA
title: "@roost/qq-media QQ 消息端点与表情内联 Markdown 出站"
lang: zh-CN
type: readme
status: active
updated: 2027-01-01
tags: [qq-official, media, markdown, outbound]
summary: QQ 官方 OpenAPI 客户端（文本/Markdown 消息端点）与表情内联 Markdown 出站发送器（单条 msg_type=2、单次被动槽位、无本地素材、无网络、无降级、脱敏摘要）；零外部依赖、全部可注入。
related: [PKG-QQ-MEDIA-EN, PKG-QQ-FACE, PKG-ADAPTER-QQ-OFFICIAL, R-004]
---

# @roost/qq-media

## 用途

`@roost/qq-media` 承载 QQ 官方消息出站（043：文本 + 表情内联 Markdown）的全部逻辑，使 `adapter-qq-official` 保持最小接线。包内零第三方依赖、无静态 `node:*` 导入、无全局单例，全部依赖（`fetchImpl`/`token`）可注入，测试完全离线。共享辅助（出站 payload、Markdown 渲染、直链/尺寸映射、文本摘要）定义在 `@roost/qq-face` 并从本包统一再导出。

043 起**不再包含**富媒体上传（`/files`）、表情图下载/缓存、本地素材读写与自动降级：表情出站唯一路径是单条 `msg_type=2` Markdown 消息内联 QFace 直链小图，图片由 QQ 平台自行转存渲染。

## 模块

### `QQOpenApi`（`src/openapi.ts`）

- 消息：`sendGroupMessage`（`POST /v2/groups/{group_openid}/messages`）/`sendPrivateMessage`（`POST /v2/users/{openid}/messages`），payload 支持 `msg_type:0` 文本（`content`）与 `msg_type:2` Markdown（`markdown.content`，外层 `content` 恒不传，官方要求传 markdown 时 content 必须为空），透传 `msg_id`/`msg_seq`；`getGatewayUrl`。
- 错误摘要：截断 300 字符、替换访问 token、`QQBot <token>` 与长 base64 串、去除控制字符/孤立代理项，绝不回显请求体或 token。
- 无任何上传端点：`uploadGroupFile`/`uploadPrivateFile` 已随 043 移除（表情直链不需要上传）。

### 出站发送（`createQQOutboundSender`）

- `createQQOutboundSender({ api, tracker?, faceImagesEnabled?, faceImageSize?, maxTextLen?, log? })`：
  1. 收集消息文本与显式 `reply` 目标；`planFaceOutbound` 规划片段并清洗标记（含遗留 `[face:N]`、原始 `<faceType=...>`、控制字符）。
  2. `faceImagesEnabled=false`（`ROOST_QQ_FACE_IMAGES=off`）或片段中无表情时走单条剥离纯文本 `msg_type:0`；含表情时走唯一 Markdown 路径：`buildQQMarkdownPayload` 生成单条 `msg_type:2`（文本段 markdown 全角转义，表情段内联 `![规范名 #Npx #Npx](QFace 直链)`，默认 20px、8–32 可调，非法值构造即拒绝）。
  3. **单次被动槽位**：群显式 `reply` 走 `reserveExplicitReply`（与自动回复共享额度与窗口）、群自动回复走 `reserveAutoReply`；取不到名额时不带 `msg_id` 主动发送（配额语义，非降级）；私聊保留显式 `msg_id` 透传。同一消息无论多少表情只占 1 次被动回复、递增一次 `msg_seq`。
  4. **无降级**：发送失败记录脱敏摘要（`sanitizeSummary` + 凭据模式替换，非 Error 抛出值同样脱敏）后原样抛出；释放名额，不重试、不剥离重发、不静默成功。
  5. 清洗后为空的消息拒绝发送（空消息）；`dispose()` 为无操作（不持有计时器/句柄）。

## 配置

由 `@roost/runtime` 读取并注入 adapter：`ROOST_QQ_FACE_IMAGES`（`auto` 默认 / `off`）与 `ROOST_QQ_FACE_IMAGE_SIZE`（整数 8–32，默认 20；`002`/浮点/越界 002 拒绝）。`ROOST_QQ_FACE_IMAGE_DIR` 已删除（设为未知变量拒绝）。`off` 时纯文本剥离路径，除 QQ API 外不发任何请求。

## 测试

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-media/test/*.test.mjs
```

覆盖 §3 矩阵：单条 `msg_type=2`（外层 `content` 为空、内联直链、顺序/默认 20px）、尺寸配置覆盖/边界/非法拒绝、多表情同条不拆条、纯文本路径、注入转义失效、标记残留为 0、**无本地素材/无网络**（fetch/fs 未被表情路径调用、无 face-image/uploader/MediaFs 导出、无 `/files` 方法）、发送失败不降级（不重试/不剥离重发/不静默、槽位释放、日志脱敏）、配额单槽占用与耗尽转主动、长文本安全截断不切语法、不支持通道拒绝、空消息拒绝。
