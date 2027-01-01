---
id: PKG-MESSAGES-BUILTIN
title: "@roost/messages-builtin 聊天记录归档模块（messages@1）"
lang: zh-CN
type: readme
status: active
updated: 2027-01-01
tags: [messages, archive, sqlite, fts5, privacy]
summary: 基于 Host SQLite 实现 messages@1 的全量聊天记录归档：入站/出站自动归档、FTS5 全文检索（不可用时降级 LIKE）、FileRef 媒体引用、去重、保留配额与隐私删除。
related: [PKG-MESSAGES-BUILTIN-EN, PKG-SESSION-BUILTIN, PKG-FILESTORE, PKG-RUNTIME]
---

# @roost/messages-builtin

## 用途

`@roost/messages-builtin` 是 `messages@1` 的内置实现（`kind: feature`，`platforms: ["node", "dsh", "android"]`，`permissions: ["storage"]`），保存**全量聊天记录归档**，独立于 `session@1` 的模型上下文窗口（`session-builtin` 负责最近 N 条/字符预算，归档不受会话裁剪或重置影响）。

- **消息元数据与媒体分离**：消息正文进入 `messages`，附件只在 `message_attachments` 保存元数据与可选 `FileRef`（`fil_<32 hex>`，来自 [files.store@1](../filestore/README.md)）；不保存二进制、base64、`data:` URI 或签名下载 URL。
- **纯 L1 实现**：源码只依赖 `@roost/kernel`、`@roost/sdk` 与 `@roost/face-markup`，不导入 `node:*` 或第三方包；SQL 全部经 `host@1` 的 `host.sql`，与 `storage-sqlite`、`session-builtin` 共用 `roost.db` 并使用独立的模块迁移记录。
- **零后台定时器**：不创建 `setInterval`；写入与清理均在调用路径内完成，`dispose()` 有界等待队列后关闭连接。

## 存储模型

表名前缀与本模块迁移记录（`roost_schema_migrations(module='messages-builtin', version=1)`）：

| 表 | 作用与关键约束 |
|---|---|
| `messages` | `seq INTEGER PRIMARY KEY AUTOINCREMENT`（稳定分页/排序）、`id`（不透明唯一 id）、`external_id`、`platform`、`bot_id`、`scope_id`、`channel_type`、`sender_id`、`sender_role`、`direction`（`in`/`out`，CHECK 约束）、`content`、`content_bytes`（UTF-8 字节估计）、`created_at`（事件/发送时间）、`archived_at`、`reply_to`、`thread_id`、`meta`（小 JSON，上限 4096 字节） |
| `message_attachments` | `message_id` 外键（`ON DELETE CASCADE`）、`file_ref`（可选 FileRef）、`kind`、`filename`、`content_type`、`size`、`width`、`height`、`meta`；**不保存二进制与 URL** |
| `messages_fts` | FTS5 虚拟表（`unicode61` 分词）：`search_text` 为 CJK 字符逐字空格的规范化索引列，`raw_content`/`sender_id` 为 UNINDEXED 列；`rowid = messages.seq` |

索引：`messages(scope_id, created_at, seq)`、`messages(created_at, seq)`、`messages(sender_id)`、`messages(direction)`、`messages(platform, bot_id)`，以及去重部分唯一索引 `(platform, bot_id, scope_id, external_id, direction) WHERE external_id IS NOT NULL AND external_id <> ''`（空 `external_id` 允许多条，不参与去重）。

### FTS 方案与降级

- 打开数据库时用 `detectFts5()` 探测宿主 SQLite 是否编译 FTS5（`CREATE VIRTUAL TABLE temp... USING fts5(x)` 探针）；支持则创建 `messages_fts` 并把既有消息回填进索引（旧库/降级期写入的行在下次启用 FTS 时自动补齐）。
- 查询词先按 Unicode 字母/数字/下划线切成最多 16 个词（单条 64 码点、总长 512 码点截断），每个词转成双引号包裹的 FTS 短语，CJK 词按逐字空格写为短语（如 `你好` → `"你 好"`），词间用 `AND` 连接。引号、`OR`/`NEAR`/`*`/`-`/`:`、SQL 片段等只作为普通词元或被分隔符切掉，不能形成 FTS 语法；所有过滤条件与 `MATCH` 参数均通过 `?` 绑定。
- 不支持 FTS5 或建表失败时自动降级为 `LIKE ... ESCAPE '\'` 多词 AND 搜索（`%`/`_`/`\` 已转义），`stats().searchMode` 返回 `"like"`；降级期删除路径无需同步 FTS，重新启用时由回填补齐。
- 片段（`snippet`）在服务端生成：长度 ≤160 码点、去除控制字符、折叠空白，并遮蔽配置密钥、URL、`data:` URI 与 ≥64 字符的长 token；`rank` 为 FTS5 `bm25`（LIKE 降级为 `null`）。

## 自动归档

- **入站**：监听 kernel 事件 `message.received`。从 `segments` 还原可读文本：`text`/`markdown` 拼接、`face` 经规范显示渲染（`【表情: 名称】`/`[表情包: 名称]`/`[表情]`），过滤原始 `<faceType=...>` 标签与旧式 `[face:N]` 占位；保留 044 附件占位文本；若文本为空但存在附件则按 kind 生成 `[图片]`/`[文件]`/`[语音]`/`[视频]`/`[附件]`。`scopeId` 优先取事件上的 `scopeId`，否则按 `resolveScopeId` 默认策略由 `platform + botId + channel + sender` 计算（与 `agent-command` 的会话 scope 一致）。附件只保存 `kind`/`filename`/`contentType`/`size`/`width`/`height` 与校验过的 `fileRef`（`fileRef`/`file_ref`/`ref` 字段，必须匹配 `fil_<32 hex>`）。
- **出站**：`agent-command` 在整轮回复全部发送成功后为每个分片 emit `message.delivered`（`{platform, botId, scopeId, channelType, senderId, senderRole, externalId, content, timestamp}`；事件名避开测试宿主/适配器层已占用的 `message.sent`）；失败回合（含中途分片失败）不 emit、不归档。监听回调只做轻量映射并进入串行队列，失败/异常仅写脱敏日志，不阻断主消息链路，也不产生未处理拒绝。
- **去重**：重复入站或重试出站按 `platform + bot_id + scope_id + external_id + direction` 命中部分唯一索引时返回既有记录并标记 `deduped: true`，不重复写入。
- **串行与事务**：所有 `append`/`list`/`search`/`stats`/删除/`sweep` 经同一 Promise 队列串行；写入在 `BEGIN IMMEDIATE` 事务中完成，遇 `SQLITE_BUSY`/`locked` 最多重试 3 次（10/20 ms 退避）。

## 服务 API（`messages@1`）

常量与类型从本包导出（不改 `@roost/sdk` 预算）：`MESSAGES_SERVICE = "messages@1"`、`MESSAGE_RECEIVED_EVENT = "message.received"`、`MESSAGE_DELIVERED_EVENT = "message.delivered"`、`messagesBuiltinModule`、`createMessagesService` 等。服务无全局单例，随模块 `dispose` 关闭。

| 方法 | 说明 |
|---|---|
| `append(entry)` | 追加一条归档，返回 `{ entry, deduped }`；自动归档走同一路径。校验必填字段、方向、附件（≤32 条）、`meta` 大小与 FileRef 格式 |
| `list({scopeId?, allScopes?, platform?, botId?, senderId?, direction?, from?, to?, limit?, before?})` | 按 `seq DESC` 稳定返回；`limit` 默认 50、上限 200（超限截断），`before` 为上一页最后一条的 `seq`。省略 `scopeId` 时必须显式 `allScopes: true`，否则拒绝 |
| `search({query, scopeId?, allScopes?, ...filters, limit?, offset?})` | FTS5（或 LIKE 降级）检索，返回 `{ message, snippet, rank }` 数组；空/纯标点查询返回 `[]`，不抛语法错误 |
| `stats({scopeId?})` | 返回 `{ scopeId, count, bytes, scopes, firstAt, lastAt, searchMode }`；`bytes` 为正文 UTF-8 字节估计（不含附件） |
| `deleteScope(scopeId)` | 事务内删除该 scope 的消息、附件元数据与对应 FTS 行，返回删除计数 |
| `deleteMessage(id)` | 按消息 id 删除单条（含附件与 FTS 行），返回是否存在 |
| `sweep({dryRun?})` | 按保留策略清理：先按天数过期，再按最大条数淘汰最旧，再按最大字节淘汰最旧；`dryRun: true` 只返回将删除的计数与释放字节数，不改数据 |
| `dispose()` | 停止接收新调用，有界等待队列（`flushTimeoutMs`，默认 1000 ms）后关闭数据库连接；幂等；关闭后所有方法以 `messages-builtin: service is closed` 拒绝 |

所有查询结果（数组、条目、附件、`meta` 嵌套对象、统计与清理结果）在返回前被冻结，调用方无法修改内部状态。错误消息统一以 `messages-builtin:` 开头，绝不包含消息正文、base64 或签名 URL。

## 配置

模块配置（`MessagesBuiltinConfig`）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `file` | `"roost.db"` | 相对宿主 `dataDir` 的安全路径；拒绝绝对路径、`..`/空段、盘符或控制字符 |
| `busyTimeoutMs` | 宿主默认（5000） | `PRAGMA busy_timeout`，整数 0–60000 |
| `retentionDays` | `90` | 保留天数（0–36500）；`0` 关闭按时间过期 |
| `maxEntries` | `100000` | 最大条数（0–10000000）；`0` 关闭条数配额 |
| `maxBytes` | `67108864`（64 MiB） | 最大正文 UTF-8 字节估计；`0` 关闭字节配额 |
| `flushTimeoutMs` | `1000` | `dispose()` 等待在途写入的上限（1–60000 ms） |
| `logger` / `secrets` | 未设置 / `[]` | 脱敏单行日志回调与需遮蔽的密钥值；日志只输出白名单元数据键，不含正文/base64/URL |

runtime 环境变量（详见 [@roost/runtime](../runtime/README.md)）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ROOST_MESSAGES_ARCHIVE` | `auto` | `auto` 挂载本模块；`off` 不挂载、不建表、不监听事件 |
| `ROOST_MESSAGES_RETENTION_DAYS` | `90` | 透传 `retentionDays`；`0` 不过期 |
| `ROOST_MESSAGES_MAX_ENTRIES` | `100000` | 透传 `maxEntries`；`0` 不限制 |

默认值依据：归档是核心可检索能力故默认开启（`auto`），但隐私敏感场景可一键 `off`；90 天覆盖常见回溯周期且避免无限增长；100000 条在本地单文件 SQLite 下规模可控；64 MiB 正文上限与附件二进制分离，防止归档本身撑大数据库。非法值在 runtime 层以 `ROOST-E-RUNTIME-002` 拒绝且不回显原值；模块层以 `messages-builtin:` 错误拒绝。

## 隐私与失败条件

- 日志与错误只输出事件名、原因码、计数与经脱敏的错误摘要（遮蔽密钥、URL、`data:` URI、长 token），不输出消息正文、附件字节或签名 URL；事件映射层不复制 `attachments[].url`、`meta` 原始对象或 `providerData`/`ext`。
- 数据库损坏（`not a database`/`corrupt`/`malformed`）或版本过新（模块记录或全局 `user_version` 高于支持版本）时拒绝打开并保留原文件；缺 `host@1` 时模块保持待激活，直接 `apply` 抛出可读错误；重复注册 `messages@1` 被拒绝。
- 底层连接关闭或只读失败时，服务方法返回可读的 `messages-builtin: <operation> failed: ...` 错误；事件监听路径捕获并记录，不影响消息主链路。

## 演进预留

`messages` 表已预留 `meta`、`reply_to`、`thread_id`；服务 API 的过滤参数与分页游标可扩展到时间范围/平台/向量检索/导出；媒体统一经 FileRef，后续加密、压缩、云同步由 `files.store@1` 承担；与 [ADR-0007](../../docs/adr/0007-io-abstraction.md) 的 `InputEnvelope` 映射留在后续接入层（当前不实现）。`messages@1` 契约暂放本包，后续如跨包复用可迁移到 `@roost/sdk` 而不改变数据结构。

## 示例

```ts
import { createContext } from "@roost/kernel";
import { hostNodeModule } from "@roost/host-node";
import { MESSAGES_SERVICE, messagesBuiltinModule } from "@roost/messages-builtin";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(messagesBuiltinModule, { file: "roost.db", retentionDays: 90, maxEntries: 100_000 });
const messages = ctx.get(MESSAGES_SERVICE);
await messages.append({
  platform: "local",
  botId: "local-bot",
  scopeId: "scope-demo",
  channelType: "private",
  senderId: "user-1",
  direction: "in",
  content: "hello archive",
});
const hits = await messages.search({ scopeId: "scope-demo", query: "hello" });
await ctx.dispose();
```
