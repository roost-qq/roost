---
id: PKG-STICKER-GALLERY
title: "@roost/sticker-gallery 表情包图库可选模块（stickers.gallery@1）"
lang: zh-CN
type: readme
status: active
updated: 2027-01-01
tags: [sticker-gallery, stickers, filestore, attachments, optional-module]
summary: 可选表情包图库模块：订阅入站消息，经 attachments.resolve@1 懒解析图片，按阈值/去重/限流/配额收藏到 files.store@1（kind 为 sticker）并提供 stickers.gallery@1 服务。
related: [PKG-STICKER-GALLERY-EN, PKG-FILESTORE, PKG-RUNTIME]
---

# @roost/sticker-gallery

## 用途

`@roost/sticker-gallery` 是可选的表情包图库模块（`kind: "feature"`，`platforms: ["node"]`，`provides: ["stickers.gallery@1"]`，`requires: ["files.store@1"]`）。默认关闭：运行时只在 `ROOST_STICKER_GALLERY=auto` 时挂载；直接装配模块时 `mode` 默认 `auto`。

- **自动收藏**：订阅内核事件 `message.received`，只处理 `kind` 为 `image`/`other` 或 `contentType` 以 `image/` 开头的附件，经 `attachments.resolve@1` 懒解析（不触网、不重复下载）。
- **零外部依赖且遵循 L1**：本包源码不导入任何 `node:*` 模块、不使用 Node `Buffer`，索引通过 `host@1` SQL 访问，图片字节通过 `files.store@1` 读写。
- **不提供模型选图/出站**：发图与语义分类留给后续模块；条目结构预留 `tags?`、`category?`、`annotations?`，服务接口预留 `pick?` 与分类过滤字段。

## 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `mode` | `auto` | `auto` 启用采集与 `stickers.gallery@1`；`off` 不打开数据库、不监听、不提供服务（运行时默认不挂载本模块） |
| `dbFile` | `sticker-gallery/gallery.sqlite` | 相对 `dataDir` 的 SQLite 索引文件（由 `host.sql` 限制在数据目录内） |
| `thresholds.allowedFormats` | `["png","jpeg","gif","webp"]` | 与 044 解析器及 046 `files.store@1` 对齐的格式白名单（BMP 不在 044 解析链内） |
| `thresholds.minBytes` / `maxBytes` | `5120` / `1048576` | 体积闭区间 5 KB–1 MB |
| `thresholds.maxEdge` | `1024` | 最长边上限（闭区间） |
| `thresholds.minRatio` / `maxRatio` | `0.75` / `1.8` | 宽高比 `width / height` 闭区间（纵向 0.75 下限取 aurabot 共识，横向 1.8 上限取 dsh-roost 共识） |
| `limits.maxPerHour` | `30` | 全局每小时成功采集上限（滑动窗口） |
| `limits.maxEntries` | `500` | 图库条目上限 |
| `limits.maxTotalBytes` | `52428800` | 图库总字节上限（50 MB） |
| `sources.groups` / `private` | `true` / `true` | 群聊与私聊来源开关；`channel` 类型不采集 |
| `sources.collectWho` / `owners` | `"all"` / `[]` | `"owner"` 时仅匹配 `platform:id` 或原始 id 的 `owners` 条目 |
| `privacy.hashSenderId` | `true` | `senderId` 默认存为 `h_<16 hex>` 哈希，不存原始用户 id |
| `privacy.includeMessageId` / `includeFilename` | `true` / `true` | 是否记录消息 id 与清洗后的显示文件名（永远不存完整路径） |
| `resolveTimeoutMs` | `15000` | 单附件解析超时，超时中止并静默跳过 |
| `logger` | 空函数 | 接收脱敏日志行（不含 base64、URL、图片字节或消息正文） |

运行时环境变量（见 [@roost/runtime](../runtime/README.md)）：`ROOST_STICKER_GALLERY`（`off|auto`，默认 `off`）、`ROOST_STICKER_GALLERY_MAX_PER_HOUR`（正整数，默认 30）、`ROOST_STICKER_GALLERY_MAX_ENTRIES`（正整数，默认 500）。其他阈值不暴露为环境变量，避免开关膨胀，仅在模块配置对象中设置。

## 采集管线

1. 校验消息形状与来源策略；同一 `(platform, botId, messageId, attachmentIndex)` 在内存中只处理一次（进行中集合 + 有界已见集合）。
2. 在解析前检查解析器/文件库服务可用性、每小时上限与条目上限，超限直接跳过且不触发下载。
3. 通过 `attachments.resolve@1` 解析附件（带超时与模块级 `AbortSignal`）；失败、超时、`unsupported` 或非图片结果静默跳过。
4. 严格解析 `data:image/...;base64,...`，先做体积上限预检再解码；先魔数嗅探格式，再解析 PNG/JPEG/GIF/WebP 头部尺寸（全部有界、畸形或截断返回失败）。
5. 依次校验格式白名单、MIME 一致性、体积、最长边、宽高比；任何不满足都按固定原因码脱敏记录并跳过。
6. 串行提交：按 `sha256` 去重 → 复查限流与条目/字节配额 → `files.store.put({ kind: "sticker", meta })` → `retain({ ref, refKind: "sticker-gallery", refId: entryId })` → 写入本地索引。任何一步失败都回滚 usage 且不写索引。
7. 模块卸载时先摘除监听、中止在途解析、等待在途任务（有界）后关闭服务与数据库；不创建 `setInterval`，所有超时定时器在 `finally` 中清除。

索引表 `sticker_gallery_entries` 记录：`id`（`stg_<32 hex>`）、`ref`、`sha256`（唯一）、`filename`、`content_type`、`size`、`width`、`height`、`platform`、`bot_id`、`scope_id`、`sender_id`、`message_id`、`collected_at`，以及预留的 `tags_json`/`category`/`annotations_json`。`files.store@1` 的 meta 只放必要元数据（`_v`、`source`、`entryId`、`format`、尺寸与来源作用域），不含 base64、签名 URL 或原始路径。

## 服务 `stickers.gallery@1`

无全局单例；随模块实例创建与销毁，卸载后调用任意方法会得到 `sticker-gallery: gallery is closed`。

- `list({ limit?, offset?, since?, source?, category?, tag? })`：按 `collected_at DESC, id ASC` 分页返回 `{ entries, total, limit, offset }`；`limit` 默认 50、范围 1–200，`offset` 非负整数；`source` 支持 `platform`/`botId`/`scopeId`/`senderId` 过滤；`since` 为 `collectedAt >= since`。
- `get(ref, { withBytes?, maxBytes? })`：返回 `{ entry, bytes?, contentType }`；默认经 `files.store.getBytes` 读取并校验长度与 `sha256`，不匹配时返回完整性错误。
- `remove(ref)`：串行释放 `refKind: "sticker-gallery"` 的 usage 后删除索引条目；不直接删除 blob，交由 `files.store` 的 TTL/配额/`sweep` 回收。不存在时返回 `{ removed: false }`。
- `clear({ all?, source?, scopeId? })`：隐私删除；必须显式 `all: true` 或提供来源过滤（可顶层 `scopeId`），逐条释放 usage 并删除索引。
- `stats()`：返回 `{ entries, bytes, maxEntries, maxTotalBytes, maxPerHour, hourlyCount, sessionCollected, sessionSkipped }`。
- `whenIdle()`：等待在途采集任务结束（测试与有序停机用）。

## 安全与边界

- 不信任附件内容、文件名与声明 MIME：魔数校验先于尺寸解析，声明 MIME 必须与嗅探结果一致；文件名只保留清洗后的显示名（去除路径分隔符、控制字符与不可见字符，截断到 64 字符）。
- 不写临时盘；图片字节只在内存中解码并交给 `files.store`。日志与错误信息只含固定原因码或不透明条目 id，不含图片字节、base64、签名 URL 或消息正文。
- 来源策略与隐私最小化：默认哈希 `senderId`，可选关闭 `messageId`/文件名记录；`clear` 支持按 scope/来源做隐私删除。
- 失败隔离：消息处理入口捕获全部异常，任何解析/存储失败都不影响消息主链路，也不产生未处理的 Promise 拒绝。

## 与 044 / 046 的关系

- 消费 `attachments.resolve@1`（044）的 `AttachmentContent` 图片结果，不自行下载 URL；`files.store@1`（046）负责 CAS blob、引用计数、逐 kind 配额与隔离。
- 运行时装配始终挂载 `filestore`（`files.store@1` 在真实运行时可用），并在 `ROOST_STICKER_GALLERY=auto` 时挂载本模块。

## 演进预留

- 条目字段 `tags`/`category`/`annotations` 与 `list` 的 `category`/`tag` 过滤位已预留；后续视觉/语义分类模块可写入。
- 服务类型保留可选 `pick(query)` 方法位，供 048 模型选图/发图使用；本包不实现模型调用或出站。
- 图库索引已按 `platform`/`bot_id`/`scope_id` 建索引，便于后续按平台或作用域扩展。
