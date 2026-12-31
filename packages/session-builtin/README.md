---
id: PKG-SESSION-BUILTIN
title: "@roost/session-builtin 内置会话存储模块"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [session, sqlite, scope]
summary: 基于 Host SQLite 实现 session@1 的内置会话服务，提供按作用域隔离的历史追加、窗口裁剪、重置统计与 0.1 默认 scopeId 解析。
related: [PKG-SESSION-BUILTIN-EN]
---

# @roost/session-builtin

## 用途

`@roost/session-builtin` 是 `session@1` 的内置实现（`kind: feature`，`platforms: ["node", "dsh", "android"]`）。它把独立运行形态下的会话历史持久化到 SQLite：按 `scopeId` 隔离消息，提供追加、读取、窗口裁剪、重置与统计，并在进程内串行化同一作用域的并发写入。

模块类型判定为 `feature`：它实现的是会话能力服务（与 `session-dsh` 同属 `session@1` 的不同实现），而非通用存储后端；同时声明 `permissions: ["storage"]`。源码仅依赖 `@roost/kernel` 与 `@roost/sdk`，不导入 `node:*` 或第三方包。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `file` | `string` | `"sessions.db"` | 数据库路径，限定在宿主 `dataDir` 内 |
| `window.maxMessages` | `number` | 未设置 | 历史读取的默认消息条数上限 |
| `window.maxChars` | `number` | 未设置 | 历史读取的默认字符预算（按 `content.length` 计） |
| `busyTimeoutMs` | `number` | 宿主默认值（5000） | 打开后设置的 `PRAGMA busy_timeout`，必须为非负整数 |

模块声明 `inject: ["host@1"]`。`window` 与单次 `history` 选项同时提供时取两者的较小值。

## Schema 版本与兼容

数据库使用按模块隔离的迁移记录表 `roost_schema_migrations(module TEXT PRIMARY KEY, version INTEGER NOT NULL)`（当前记录 `session-builtin` = `1`），迁移步骤数组化并在 `BEGIN IMMEDIATE` 事务内检查与写入。与 `@roost/storage-sqlite` 共用同一 SQLite 文件时，两模块各自记录版本、互不覆盖，任意初始化顺序都会建齐各自表。表结构：

- `sessions(scope_id PRIMARY KEY, created_at, updated_at, reset_count)`；
- `session_messages(id PRIMARY KEY, scope_id REFERENCES sessions ON DELETE CASCADE, seq, role, content, segments, origin, meta, at, UNIQUE(scope_id, seq))`；
- 索引 `session_messages(scope_id, seq)`。

兼容与升级口径：

- 旧库（由旧版本创建，存在 `sessions`/`session_messages` 旧表且 `PRAGMA user_version = 1`、无本模块记录）：识别为已到当前版本，不重复执行 DDL，直接补写本模块记录；既有数据保留。
- 新库或已被另一模块初始化过 `user_version = 1` 但本模块表不存在的库：本模块从 0 执行自身迁移并写入记录，不受全局 `user_version` 影响。
- 本模块记录或旧全局 `user_version` 高于代码支持版本：拒绝打开并保留原库；文件损坏时返回明确错误且不覆盖原文件。全局 `PRAGMA user_version` 仍会随迁移推进到 `1` 以兼容旧工具读取。

`segments`、`origin`、`meta` 以 JSON 文本存储；读取时若 JSON 损坏则丢弃该可选字段，不影响整条历史返回。

## 写入与并发

`append` 在 `BEGIN IMMEDIATE` 事务中分配 `seq = MAX(seq) + 1`、插入消息并更新 `sessions.updated_at`；数组输入按序分配连续 `seq`，任一条失败整批回滚。进程内按 `scopeId` 维护 Promise 队列，同一作用域的 `append` 与 `reset` 按调用顺序串行执行，不同作用域互不阻塞；`history`、`stats` 会等待该作用域队列清空后再读取，`scopes` 等待全部队列，确保紧随写入的读取看到最新状态。`reset` 仅删除目标作用域的消息并递增 `reset_count`，重复重置会继续累加计数；对不存在的空作用域也会建立 `sessions` 行。

## 窗口规则（`trimWindow`）

纯函数 `trimWindow(entries, { maxMessages?, maxChars?, includeSystem? })` 的规则：

1. `system` 消息在 `includeSystem` 为真（默认）时始终保留在结果头部，且不占用 `maxMessages`/`maxChars` 预算；`includeSystem: false` 时不返回。
2. 非系统消息按时间顺序从末尾向前保留，直到达到条数或字符预算（每条按 `content.length` 计）。
3. 当 `maxMessages` 与 `maxChars` 均大于 0 时，至少保留最后一条非系统消息，即使其自身超过 `maxChars`；任一预算为 0 时不保留任何非系统消息。
4. 输出保持 `seq` 升序；`history` 先按 `limit` 取最近 N 条，再应用与配置合并后的窗口预算。

## scopeId 规则与限制（0.1）

`resolveScopeId(chat, policy?)` 返回以 `scp2_` 开头的不透明标识，内容为 `base64url(encodeKey(["scp2", platform, botAccount, kind, ...tail]))`：结构化 JSON 数组编码保证字段含 `:`、U+001F、NUL、引号、Unicode 或孤立代理项时也不会碰撞，输出为 URL/键安全的确定性字符串，跨进程稳定，不解析也不生成旧 `chatId`/`sessionKey` 模板。`decodeScopeId(id)` 可把 `scp2_` 标识还原为结构化字段；旧 `scp_` 标识与畸形输入返回 `undefined`。

- 群、频道、线程默认 `per-chat`：按 `platform + botAccount + container.kind + container.id` 隔离（线程同时纳入 `parentId`）。
- 私聊默认 `per-channel-peer`：按 `platform + botAccount + peerId` 隔离，`peerId` 缺省时依次回退到 `senderId` 与 `container.id`。
- 私聊 `per-channel`：按 `platform + botAccount + container.id` 隔离，忽略 `peerId`。
- 0.1 仅支持上述两种 `dmScope`、`per-chat` 容器模式与 `group: "group-shared"`（默认值，可显式传入）；`per-thread`、`per-guild`、`linked-channels`、`per-member`、`hybrid`、`per-peer`、`main` 等模式以及任何显式 `memoryScope`、`threadInherit` 取值（包括 `"none"`）在 0.2 及以后提供，当前传入会在生成标识前抛出以 `scope:` 开头的明确错误。
- 新旧键兼容/迁移口径：新版本只生成 `scp2_`；旧版本写入的 `scp_` 历史记录保留在原库中、不自动重写，也不会被 `resolveScopeId` 再次生成。升级后若需延续旧会话历史，由调用方/迁移工具按旧 `scp_` 标识显式映射或搬运数据；0.1 不内置自动迁移。

## 失败条件

- `host@1` 缺失：内核保持待激活；直接 `apply` 抛出 `session-builtin: missing host@1 service`。
- 数据库版本过新或损坏：分别抛出带 `session-builtin: ` 前缀的可读错误，原文件保留。
- 非法输入：`scopeId` 非空、角色属于 `system|user|assistant|tool`、`content` 为字符串。
- 服务关闭后调用：抛出 `session-builtin: service is closed`。

## 示例

```ts
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule } from "@roost/host-node";
import { resolveScopeId, sessionBuiltinModule } from "@roost/session-builtin";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(sessionBuiltinModule, { file: "sessions.db", window: { maxMessages: 20 } });

const scopeId = resolveScopeId({
  platform: "qq",
  botAccount: "bot-1",
  container: { kind: "group", id: "group-1" },
});
const sessions = ctx.get(CONTRACTS.session);
await sessions.append(scopeId, [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Hello" },
]);
const history = await sessions.history(scopeId, { maxMessages: 10 });
await ctx.dispose();
```
