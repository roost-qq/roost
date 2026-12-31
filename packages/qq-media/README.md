---
id: PKG-QQ-MEDIA
title: "@roost/qq-media QQ 富媒体上传、表情图缓存与有序出站"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [qq-official, media, upload, cache, outbound]
summary: QQ 官方 OpenAPI 客户端（消息+富媒体 /files 上传）、表情图按需下载与有界磁盘缓存、上传缓存与并发去重、文本+图片有序出站计划与发送（被动回复配额/msg_seq、失败降级剥离、脱敏摘要）；零外部依赖、全部可注入。
related: [PKG-QQ-MEDIA-EN, PKG-QQ-FACE, PKG-ADAPTER-QQ-OFFICIAL, R-004]
---

# @roost/qq-media

## 用途

`@roost/qq-media` 承载 QQ 官方富媒体表情出站的全部逻辑，使 `adapter-qq-official` 保持最小接线（src ≤1200 行）。包内零第三方依赖、无静态 `node:*` 导入、无全局单例，全部依赖（`fetchImpl`/`fs`/`now`/`timers`/`token`）可注入，测试完全离线。纯函数出站计划、图片校验、文本/哈希辅助与 `MediaFs` 端口定义放在 `@roost/qq-face` 并从本包统一再导出（模块预算 ≤2000 行）。

## 模块

### `QQOpenApi`（`src/openapi.ts`）

- 消息：`sendGroupMessage`/`sendPrivateMessage`（`msg_type:0` 文本、`msg_type:7` 媒体，透传 `msg_id`/`msg_seq`/`media:{file_info}`）、`getGatewayUrl`。
- 富媒体上传：`uploadGroupFile`（`POST /v2/groups/{group_openid}/files`）与 `uploadPrivateFile`（`POST /v2/users/{openid}/files`），请求字段 `file_type:1`（图片）、`file_data`（base64）、`file_name`、`srv_send_msg:false`；返回 `file_uuid`/`file_info`/`ttl`。
- 错误摘要：截断 300 字符、替换访问 token、`QQBot <token>` 与长 base64 串、去除控制字符/孤立代理项，绝不回显请求体（`file_data`）或 token。

### 表情图解析（`createFaceImageService`）

- 来源顺序：本地目录 `localDir`（`<faceId>.png` / `<faceId>.jpg`，非法内容直接失败不回退下载）→ 磁盘缓存 `cacheDir`（默认 `<dataDir>/qq-face-images`）→ 白名单 https 下载（`faceImageUrl`，QFace 128×128）。
- 安全边界：仅 `https:` 且主机在白名单（默认 `koishi.js.org`/`qzonestyle.gtimg.cn`，拒绝自定义端口/userinfo）；重定向最多 2 跳且每跳校验主机；超时（默认 10s，AbortController + 计时器清理）；单图 ≤512KB（content-length 预检 + 流式累计上限）；尺寸 ≤2048px；PNG/JPEG 魔数与 content-type 一致；拒绝 SVG/HTML/其他格式。
- 缓存：原子落盘（临时文件 + rename，由 `MediaFs.writeFileAtomic` 提供）；磁盘缓存 TTL（默认 7 天）与 LRU 上限（默认 64 文件 / 8MB，超限按 mtime 淘汰最旧）；失败负缓存（默认 5 分钟、有界 256 项）；同 `faceId` 并发解析去重；`dispose()` 中止在途请求、清理计时器与状态。任何失败返回 `{ok:false, reason}`，不抛未捕获异常。
- 文件系统端口 `MediaFs` 可注入；Node 默认 `createNodeMediaFs()` 通过 `process.getBuiltinModule` 获取 `node:fs/promises`/`node:path`（无静态 `node:*` 导入，保持 L1 门禁；其他宿主可不提供端口或注入实现）。

### 上传缓存（`QQMediaUploader`）

- `uploadImage({ scene, target, bytes, fileName?, mime?, contentHash? })`：校验图片字节（≤5MB、PNG/JPEG、尺寸 ≤2048）后以 base64 直传 `/files`，一次调用最多一次请求（不自动重试）；响应必须含非空 `file_info`，`ttl` 非法即判畸形响应。
- 缓存键为 `[scene, target, "image", sha256(bytes)]`（结构化 JSON 编码，无拼接碰撞）；命中刷新 LRU；TTL 取服务端 `ttl` 减 60s 安全余量并受 3 天上限约束（`ttl=0` 视作上限）；容量默认 128 条；并发同键去重；`clear()`/`dispose()` 清理。
- 错误统一为 `QQMediaError`（`code`/`status`），消息脱敏且截断。

### 出站计划与发送

- `toQQPayload(message, options)`：纯文本 `msg_type:0`；`【表情: 名称】` 等标记被剥离，绝不产生 `0x14`；原始 `<faceType=...>`/遗留 `[face:N]`/控制字符清洗，代理对安全截断；`markdownSafe` 通道同样只剥离。
- `planQQOutboundParts({ segments, maxParts, maxTextLen })`：把 `planFaceOutbound` 片段合并相邻文本、按总文本预算截断、丢弃纯空白文本，并在超出分片上限时**优先保留全部文本、从尾部裁剪图片**。
- `buildQQPartPayload({ part, fileInfo?, msgId?, msgSeq? })`：文本 → `{content, msg_type:0}`；图片 → `{content:" ", msg_type:7, media:{file_info}}`（`msg_type=7` 时官方要求 `content` 非空占位）。
- `createQQOutboundSender({ api, tracker?, faceImages?, uploader?, faceImagesEnabled?, markdownSafe?, maxTextLen?, maxParts? })`：
  1. `planFaceOutbound` 规划；`markdownSafe`/关闭图片/未注入服务时走单条剥离纯文本。
  2. 群被动回复按 `tracker.availableAutoReplies`（自动）或 `tracker.availableReplies`（显式 `reply`）限制分片数；0 时降级为不带 `msg_id` 的主动文本。
  3. 先解析/上传表情图（失败丢弃并记录脱敏日志），再把被丢弃表情两侧的文本合并；最终分片数不足原计划时不浪费配额。
  4. 群显式 `reply` 逐片 `reserveExplicitReply`（与自动回复共享 5 次/5 分钟额度与窗口，取不到名额的后续分片不带 `msg_id` 主动发送并记录日志）；群自动回复逐片 `reserveAutoReply`（失败归还、成功提交；竞争失败时释放并降级单条纯文本）。
  5. 顺序发送：文本失败即失败并释放剩余名额；图片发送失败只释放该片并继续后续分片；全部失败或无分片时拒绝发送（空消息）。
  6. 返回首个成功分片的消息 id；不丢正文、不重试风暴。

## 配置

由 `@roost/runtime` 读取并注入 adapter：`ROOST_QQ_FACE_IMAGES`（`auto` 默认 / `off`）与 `ROOST_QQ_FACE_IMAGE_DIR`（本地目录，最高优先级）。`off` 时 `createQQOutboundSender` 直接走剥离路径，`createFaceImageService` 的 `resolve` 返回 `disabled`，不产生任何 QFace 下载请求。

## 测试

```sh
node --import ./packages/kernel/test/ts-loader.mjs --test packages/qq-media/test/*.test.mjs
```

覆盖下载白名单/重定向/超时/大小/魔数/content-type/尺寸、本地覆盖与路径/格式校验、缓存命中/过期/容量/并发/负缓存、上传缓存 TTL/LRU/并发/畸形响应/脱敏、计划器顺序与上限、发送器多片顺序/配额/降级/空消息/显式回复、`createNodeMediaFs` 真实临时目录原子写读。
