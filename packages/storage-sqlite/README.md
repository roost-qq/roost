---
id: PKG-STORAGE-SQLITE
title: "@roost/storage-sqlite SQLite 键值存储模块"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [storage, sqlite, storage-kv]
summary: 基于 Host SQLite 实现 storage.kv@1 的命名空间键值存储模块，支持 schema 版本校验、事务写入、损坏与版本过新保护。
related: [PKG-STORAGE-SQLITE-EN]
---

# @roost/storage-sqlite

## 用途

`@roost/storage-sqlite` 是 `storage.kv@1` 的最小 SQLite 实现（`kind: storage`，`platforms: ["node", "dsh", "android"]`）。模块通过 `host@1` 的 `host.sql` 打开数据库，提供按命名空间隔离的字符串键值读写；需要存储对象时由调用方自行进行 JSON 序列化。

本包仅依赖 `@roost/kernel` 与 `@roost/sdk` 两个工作区包，源码不导入 `node:*` 或任何第三方依赖。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `file` | `string` | `"storage.db"` | 数据库文件路径，限定在宿主 `dataDir` 内，相对路径相对于 `dataDir` |
| `busyTimeoutMs` | `number` | 宿主默认值（5000） | 打开后设置的 `PRAGMA busy_timeout`，必须为非负整数 |

模块声明 `inject: ["host@1"]`；缺少 `host@1` 时内核保持模块为 `PENDING`，待宿主提供后自动激活。

## 服务契约（`storage.kv@1`）

- `get(namespace, key)`：返回字符串值；键不存在时返回 `undefined`。
- `set(namespace, key, value)`：以单条 `INSERT ... ON CONFLICT DO UPDATE` 写入或更新，写入即提交。
- `delete(namespace, key)`：删除并返回是否命中记录。
- `list(namespace, prefix?)`：按键的字典序返回 `{ key, value }` 列表，可按前缀过滤。
- `clear(namespace?)`：传入命名空间时仅清除该命名空间，不传时清除全部记录。
- `close()`：关闭数据库，幂等；关闭后调用其他方法返回可读错误。

所有方法在单连接上同步执行，Promise 的完成顺序与调用顺序一致。错误信息统一使用 `storage-sqlite: ` 前缀。

## Schema 版本与兼容

数据库使用按模块隔离的迁移记录表 `roost_schema_migrations(module TEXT PRIMARY KEY, version INTEGER NOT NULL)`（当前记录 `storage-sqlite` = `1`），迁移步骤以数组形式定义；打开时在 `BEGIN IMMEDIATE` 事务内读取记录与 `PRAGMA user_version` 并复核，事务内完成迁移与记录更新，失败时回滚并保留原错误。与 `@roost/session-builtin` 共用同一 SQLite 文件时，两模块各自记录版本、互不覆盖，任意初始化顺序都会建齐各自表。

- 已有本模块记录：记录版本高于目标时拒绝打开并保留原库；等于目标时跳过迁移；低于目标时按数组补齐并更新记录。
- 旧库（无迁移表、存在 `kv` 旧表且 `PRAGMA user_version = 1`）：识别为已到当前版本，不重复执行 DDL，直接补写本模块记录，既有数据保留。
- 旧表不存在（即使全局 `user_version` 已被另一模块设为 `1`）：本模块从 0 执行自身迁移并写入记录。
- 旧全局 `PRAGMA user_version` 高于支持版本且无本模块记录/旧表：在创建迁移表前拒绝打开，原库与既有表保持不变。
- 打开失败（例如文件损坏）时返回明确错误，不覆盖、不新建文件顶替原库。全局 `PRAGMA user_version` 仍会推进到 `1` 以兼容旧工具读取。
- 键值数据格式本身不做转换；历史格式迁移由后续兼容模块承担。

## 失败条件

- `host@1` 缺失：内核保持待激活；直接调用 `apply` 时抛出 `storage-sqlite: missing host@1 service`。
- 数据库版本过新：抛出 `storage-sqlite: database schema version ... is newer than supported version ...`。
- 数据库损坏或不可读：抛出 `storage-sqlite: database "..." is corrupt or unreadable ...`，原文件保留。
- 参数非法：命名空间、键必须为非空字符串，值必须为字符串，`busyTimeoutMs` 必须为非负整数。
- 服务关闭后调用：抛出 `storage-sqlite: service is closed`。

## 示例

```ts
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule } from "@roost/host-node";
import { storageSqliteModule } from "@roost/storage-sqlite";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(storageSqliteModule, { file: "storage.db", busyTimeoutMs: 3000 });

const kv = ctx.get(CONTRACTS.storageKv);
await kv.set("settings", "theme", "dark");
const theme = await kv.get("settings", "theme");
await kv.close();
await ctx.dispose();
```
