---
id: PKG-RUNTIME
title: "@roost/runtime 共享运行时装配与配置层"
lang: zh-CN
type: readme
status: active
updated: 2027-01-01
tags: [runtime, config, assembly, redaction]
summary: CLI/WebUI/沙箱共享的运行时装配层：环境配置校验与脱敏摘要、host-node+SQLite+session+provider+agent-command+适配器装配、有界就绪与失败逆序释放、本地收发桥。
related: [PKG-RUNTIME-EN, PKG-UI-CLI, PKG-ADAPTER-LOCAL]
---

# @roost/runtime

## 职责

`@roost/runtime` 是 0.1 共享运行时装配与配置层（库包，非内核模块，不导入 `node:fs`/`node:sqlite`/`node:path`，数据库一律经 `@roost/host-node` 的 Host API 打开）。`roost chat`、`roost run`、后续 `ui-web`、`roost serve` 与 `roost sandbox`（030）复用同一装配，确保同一内核行为一致。

## `loadRuntimeConfig({ env, mode, overrides? })`

- `mode` 只接受 `"qq" | "local"`；`env` 中未在下表白名单内的 `ROOST_*` 变量一律显式拒绝（`ROOST-E-RUNTIME-002`），不静默忽略、不做旧配置兼容。
- `overrides` 优先于 `env` 同名项；`adapters` 可显式指定 `["local"]`、`["qq"]` 或 `["local", "qq"]`（供 030 多通道复用）；缺省 `qq` 模式为 `["qq"]`，`local` 模式为 `["local"]`。

### 环境变量全表

| 变量 | 必需条件 | 默认 | 校验/说明 |
|---|---|---|---|
| `ROOST_AI_BASE_URL` | 始终必需 | — | http/https URL，含主机，不含 `?`/`#`；去尾斜杠；请求地址为 `${baseUrl}/chat/completions` |
| `ROOST_AI_API_KEY` | 始终必需 | — | 非空字符串；进入 agent `secrets` 脱敏表，不写入摘要/错误 |
| `ROOST_AI_MODEL` | 始终必需 | — | 非空字符串；传给 provider 与 agent |
| `ROOST_AI_TIMEOUT_MS` | 可选 | provider 默认 60000 | 正整数 |
| `ROOST_AI_MAX_RETRIES` | 可选 | provider 默认 2 | 非负整数 |
| `ROOST_AI_VISION` | 可选 | `auto` | 视觉协商（044）：`auto`（请求含图片时发送多模态 content）或 `off`（图片部件替换为 alt 文本占位，注明模型不具备视觉能力，绝不静默丢图）；其他值显式拒绝（`ROOST-E-RUNTIME-002`）；写入摘要 `aiVision` |
| `ROOST_QQ_APP_ID` | `qq` 适配器启用时必需 | — | 非空字符串（非密钥，listening 中可见） |
| `ROOST_QQ_CLIENT_SECRET` | `qq` 适配器启用时必需 | — | 非空字符串；进入 `secrets` 脱敏表，绝不外显 |
| `ROOST_QQ_FACE_IMAGES` | 可选 | `auto` | 表情出站模式：`auto`（单条 Markdown `msg_type=2` 内联直链小图）或 `off`（显式关闭表情出站，剥离全部标记为纯文本，除 QQ API 外不发网络请求）；其他值显式拒绝（`ROOST-E-RUNTIME-002`） |
| `ROOST_QQ_FACE_IMAGE_SIZE` | 可选 | `20` | Markdown 内联表情图边长（整数 8–32；`002`/浮点/越界/非数字 002 拒绝）；写入摘要 `qqFaceImageSize`。`ROOST_QQ_FACE_IMAGE_DIR` 已删除，设为未知变量拒绝（043 无本地表情素材） |
| `ROOST_STICKER_GALLERY` | 可选 | `off` | 可选表情包图库模块开关：`off`（默认，不挂载）或 `auto`（挂载 `sticker-gallery`，监听入站图片并收藏到 `files.store@1`）；其他值显式拒绝（`ROOST-E-RUNTIME-002`）；写入摘要 `stickerGallery` 与 `modules` |
| `ROOST_STICKER_GALLERY_MAX_PER_HOUR` | 可选 | `30` | 图库每小时采集上限（正整数）；写入摘要 `stickerMaxPerHour`；仅在该模块挂载时生效 |
| `ROOST_STICKER_GALLERY_MAX_ENTRIES` | 可选 | `500` | 图库条目上限（正整数）；写入摘要 `stickerMaxEntries`；仅在该模块挂载时生效 |
| `ROOST_DATA_DIR` | 可选 | `~/.roost`（host-node 解析） | 非空路径；设置后写入摘要 `dataDir` |
| `ROOST_OWNERS` | 可选 | 空 | 逗号分隔 `platform:id` 或纯 id（如 `local:local-user`）；条目非空、无空白/控制字符且符合身份语法 |
| `ROOST_ADMINS` | 可选 | 空 | 同 `ROOST_OWNERS` |
| `ROOST_GROUP_DEFAULT_ENABLED` | 可选 | `true` | `true`/`false`/`1`/`0` |
| `ROOST_CHAT_BOT_ID` | 可选 | `local-bot` | 非空且无空白/控制字符；本地适配器 `id` 与入站默认 `botId` 一致 |
| `ROOST_SYSTEM_PROMPT` | 可选 | agent-command 默认提示词 | 字符串（空/空白串表示不注入默认人格 system 消息；来源上下文 `[context]` 消息由 agent `sourceContext`（默认开启）作为独立 system 消息注入，需关闭时在 agent 配置设 `sourceContext.enabled=false`） |
| `ROOST_READY_TIMEOUT_MS` | 可选 | `15000` | 正整数毫秒，约束启动/就绪等待 |
| `ROOST_MESSAGES_ARCHIVE` | 可选 | `auto` | 全量聊天记录归档（`messages@1`）：`auto`（默认挂载 `messages-builtin`）或 `off`（不挂载、不建表、不监听事件）；其他值显式拒绝（`ROOST-E-RUNTIME-002`）；写入摘要 `messagesArchive` |
| `ROOST_MESSAGES_RETENTION_DAYS` | 可选 | `90` | 归档保留天数（整数 0–36500）；`0` 表示不按时间过期；非法值 `002` 拒绝且不回显原值；写入摘要 `messagesRetentionDays` |
| `ROOST_MESSAGES_MAX_ENTRIES` | 可选 | `100000` | 归档条数上限（整数 0–10000000）；`0` 表示不限制条数；非法值 `002` 拒绝且不回显原值；写入摘要 `messagesMaxEntries` |

`summary`（`RuntimeConfigSummary`）字段：`mode`、`model`、`baseUrl`（仅 `协议://主机[:端口]`，剥掉 userinfo/path/query/hash）、`dataDir`、`owners`（数量）、`admins`（数量）、`adapters`、`groupDefaultEnabled`、`chatBotId`、`aiVision`（`auto`/`off`）、`qqFaceImages`（`auto`/`off`）、`qqFaceImageSize`（默认 20）、`messagesArchive`（`auto`/`off`）、`messagesRetentionDays`、`messagesMaxEntries`、`stickerGallery`（`off`/`auto`）、`stickerMaxPerHour`（默认 30）、`stickerMaxEntries`（默认 500）、`modules`（装配的模块名列表；`messagesArchive=off` 时不含 `messages-builtin`，`stickerGallery=off` 时不含 `sticker-gallery`）。摘要绝不包含 `apiKey`、`clientSecret`、`Authorization` 头或聊天内容。

## `createRoostRuntime(options)`

- 输入：可直接传 `config`（`loadRuntimeConfig` 返回值），或传 `env`/`mode`/`overrides` 内部调用 `loadRuntimeConfig`；可注入 `fetchImpl`（模型）、`sleepImpl`、`now`、`logger`（写 stderr 的建议方）、`adapterModule`（单适配器覆盖）或 `adapterModules`/`adapterModuleConfigs`（按适配器 id 覆盖）、`qqOptions`（QQ socket/fetch 等测试注入）与 `readyTimeoutMs`。传注入覆盖模块时，该模块也会收到本适配器默认配置（如 QQ 的 `appId`/`clientSecret`），由调用方保证不打印。
- 装配顺序：创建 `createNodeHostRuntime({ dataDir })` → `ctx.provide("host@1", attachNodeFileBackend(host))` 并注册 `closeAll` effect → `storage-sqlite`（`file: "roost.db"`）→ `filestore`（始终挂载，提供 `files.store@1`，默认 `file` 后端落在 `dataDir/filestore`）→ `session-builtin`（同 `file: "roost.db"`，依赖 025 模块隔离 schema 共存）→ `messages-builtin`（`ROOST_MESSAGES_ARCHIVE=auto` 时挂载，同 `file: "roost.db"`，在 `session-builtin` 之后、`agent-command` 之前使入站/出站事件监听就位；`off` 时跳过且不建表）→ `ai-provider-openai-compatible` → `agent-command`（owners/admins/systemPrompt/groupDefault、`secrets` 含 AI key 与 QQ secret）→ 条件挂载 `sticker-gallery`（仅 `ROOST_STICKER_GALLERY=auto`，传入每小时/条目上限与脱敏 logger）→ 配置中的适配器（`localAdapterModule` 或 `qqOfficialModule`）。
- 就绪：等待全部 fiber `ready`，再逐个检查适配器服务 `adapter.<id>@1` 存在并等待 `bot.ready`（QQ 网关 READY），受同一有界 deadline 约束。
- 失败/超时：`dispose()`（`ctx.dispose()` 逆序释放 + `hostRuntime.closeAll()` 关全部 DB）后重抛 `RuntimeError`（`ROOST-E-RUNTIME-003`，错误文本经密钥脱敏），不残留监听或 DB 句柄。
- 返回契约（`RoostRuntime`，030 直接复用）：

| 字段 | 类型/说明 |
|---|---|
| `ctx` / `kernel` | 同一个内核根 `Kernel` 实例（`Context`） |
| `hostRuntime` | `NodeHostRuntime`（`host`、`closeAll()`） |
| `config` | 完整解析配置（含密钥，勿外发）；其 `summary` 已更新为实际 `dataDir` |
| `summary` | 脱敏配置摘要 |
| `ready` | 已 resolve 的 `Promise<void>`（`createRoostRuntime` 本身完成就绪后才返回） |
| `fibers` | 本次加载的 fiber 快照 |
| `dispose()` | 幂等异步函数，重复调用返回同一 Promise；`ctx.dispose()` 后确保 `closeAll()` |
| `local?` | 加载 local 适配器时存在：`{ adapter, send(input): string, replies(listener): () => void }`。`send` 构造本地入站并发 `message.received` 后同步返回消息 `id`；`replies` 订阅出站回复并返回取消函数 |
| `whenIdle()` | 等待 `agent@1` 的 `whenIdle()`，测试与 CLI 用于等待回合完成 |
| `status()` | `{ ok:true, mode, state: "ready"|"disposed", summary, adapters, fibers }`（不含密钥） |

## 错误码

- `ROOST-E-RUNTIME-001`：缺失或空白的必需配置。
- `ROOST-E-RUNTIME-002`：非法配置值、畸形 `ROOST_OWNERS`/`ROOST_ADMINS`、未知 `ROOST_*` 变量、不支持的模式/适配器列表。
- `ROOST-E-RUNTIME-003`：模块/数据库/适配器加载失败、就绪或网关 READY 超时。

CLI（`run`/`chat`）统一以退出码 1 表示上述配置或启动失败，用法错误为退出码 2。
