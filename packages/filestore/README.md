---
id: PKG-FILESTORE
title: "@roost/filestore 文件管理底座（files.store@1）"
lang: zh-CN
type: readme
status: active
updated: 2027-01-02
tags: [filestore, storage, cas, files-store, security]
summary: 基于内容寻址 blob 与 SQLite 三表索引实现 files.store@1，提供 usage 钉住保留、逐 kind TTL 与配额、隔离防重放、作用域权限和流式 I/O。
related: [PKG-FILESTORE-EN]
---

# @roost/filestore

## 用途

`@roost/filestore` 是 `files.store@1` 的默认实现（`kind: "storage"`，`platforms: ["node"]`），契约冻结于 [ADR-0006](../../docs/adr/0006-filestore.md)，安全边界由 [R-010](../../rules/R-010-file-storage.md) 与 [boundaries](../../docs/conventions/boundaries.md) 约束，公开类型定义在 [packages/sdk/src/files.ts](../sdk/src/files.ts)。

- **内容与逻辑身份分离**：blob 按未压缩逻辑负载的 SHA-256 寻址；每次 `put` 生成独立的不透明 `FileRef`（`fil_<32 hex>`）。同字节多次入库共享物理 blob 与 `file` 行，但各自拥有独立的 `asset` 行、`kind`、元数据与 `usage` 生命周期。
- **纯 L1 实现**：本包源码不导入任何 `node:*` 模块或第三方包，也不使用 Node `Buffer`；SQL 只经 `host.sql`，二进制读写只经注入的 `FileStoreBackend`。
- **不触网、不接收 URL**：`put` 只接受 `bytes` 或 `stream`（二者恰好传一）。URL 白名单、HTTPS、SSRF/重定向防护与下载超时属于适配器/安全下载层职责。底座也不生成公网永久 URL。
- **零后台定时器**：底座不创建 `setInterval`；`sweep` 只由调用方显式触发（支持无副作用 `dryRun`）。

## 安装与装配

内核模块 `filesStoreModule`（模块名 `filestore`）声明 `inject: ["host@1"]` 并 `provide` `files.store@1`：

- 若 `host@1` 带有 `createFileBackend`（例如经 `attachNodeFileBackend(host)` 包装后的宿主），模块自动创建默认 `file` 后端。
- 若宿主来自 `hostNodeModule`（提供的是不含 `createFileBackend` 的裸 `host`），须在模块配置中显式传入 `backend: createNodeFileBackend({ dataDir })`，否则以 `002` 拒绝且不打开数据库。
- 直接装配也可调用 `createFileStore({ host, ... })` 同步返回 `FileStore` 实例。

```ts
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule, createNodeFileBackend } from "@roost/host-node";
import { filesStoreModule } from "@roost/filestore";

const ctx = createContext();
ctx.plugin(hostNodeModule, { dataDir: "./data" });
ctx.plugin(filesStoreModule, {
  backend: createNodeFileBackend({ dataDir: "./data" }),
});

const files = ctx.get(CONTRACTS.filesStore);
const { ref } = await files.put({ kind: "image", bytes: pngBytes });
await files.retain({ ref, refKind: "message", refId: "m-1001" });
const { stream } = await files.get(ref);
await files.release({ ref, refKind: "message", refId: "m-1001" });
await ctx.dispose();
```

## 物理布局与存储格式

相对实例 `dataDir`：

- SQLite 元数据：`<dataDir>/filestore/files.sqlite`（WAL、`foreign_keys = ON`、`busy_timeout` 默认 5000 ms，可配 `0..60000`）。
- 内容 blob：`<dataDir>/filestore/blobs/<sha前2位>/<sha第3-4位>/<完整64位小写sha256>`。
- 临时文件：`<dataDir>/filestore/blobs/.tmp/<uuid>.tmp`，与最终 blob 同文件系统；写入后 `fsync`，通过 `fs.link` 原子无覆盖落位（不支持硬链接时回退 `COPYFILE_EXCL`），绝不覆盖已有 blob。
- blob 帧头固定 10 字节：`magic "ROFS"(4B) + version(u8=1) + codec(u8, 0=raw, 1 预留 zstd) + flags(u32 BE=0)`，后接完整负载。`sha256` 与 `size` 均指逻辑负载（不含 10 字节头）。读取时 magic/version/codec/flags 任一不符以 `004` 拒绝并隔离拉黑。

SQLite 表遵循 `<module>_<name>` 命名：

| 表 | 作用与关键约束 |
|---|---|
| `filestore_file` | `sha256` 主键，`size`、`created_at`、`last_access_at`；仅无 `asset` 引用时可删 |
| `filestore_asset` | `id`（`FileRef`）主键，`kind`、`filename`、`content_type`、`sha256` 外键（`ON DELETE RESTRICT`）、`owner`、`scope_id`、`created_by`（来源 JSON）、`meta`（JSON 文本）、`quarantined`、`quarantine_reason`、`created_at` |
| `filestore_usage` | 组合主键 `(owner, ref_kind, ref_id, asset_id)`，`asset_id` 外键（`ON DELETE RESTRICT`）；行存在即引用（幂等、无负计数） |
| `filestore_blocklist` | `sha256` 主键 + `reason` + `created_at`；独立于 `file`/`asset` 生命周期，GC 永不删除 |

Schema 迁移记录在 `roost_schema_migrations` 的 `module = 'filestore'`（当前 `version = 1`）与 `PRAGMA user_version`；检测到更高版本时关闭连接并拒绝打开，不修改原库数据。所有 SQL 参数经 `?` 绑定，组合键用 SQLite 原生多列主键，不拼接分隔符字符串。

## 配置（`FilesStoreConfig`）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `dbFile` | `"filestore/files.sqlite"` | 相对 `dataDir` 的安全相对路径；拒绝绝对路径、`.`/`..`/空段、反斜杠逃逸与 `:`（防盘符/ADS） |
| `busyTimeoutMs` | `5000` | 整数 `0..60000` |
| `owner` | `"runtime"` | 根句柄主体标识，`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` |
| `scopeId` | 未设 | 绑定作用域（如 `resolveScopeId` 的 `scp2_...`，其编码须合法）；也可为不含控制字符的 1–200 字符标识 |
| `allowedKinds` / `allowedRefKinds` | 未设 | 白名单数组；对受限视图生效 |
| `allowQuarantine` / `allowSweep` | 根句柄 `true`，受限句柄 `false` | 受限视图默认关闭；派生时显式请求 `true` 仅在父句柄已允许时保留，父句柄为 `false` 时以 `007` 拒绝（不可放宽） |
| `defaultKindPolicy` | `{}` | 全 kind 默认策略覆盖项（叠加在内置默认之上） |
| `kinds` | `{}` | 单 kind 覆盖项，键须匹配 `/^[a-z][a-z0-9-]{0,63}$/`；优先级：内置默认 < `defaultKindPolicy` < `kinds[kind]` |
| `unknownKindPolicy` | `"temp"` | 未知合法 kind 使用 `temp` 回退策略（可再叠 `kinds[kind]`），或 `"reject"` 拒绝新 `put`（存量 `get`/`sweep` 不受影响） |
| `allowActiveContent` | `false` | 为 `true` 时也仅放行与嗅探标记匹配（或未声明但嗅探为对应类型）的 HTML/SVG，绝不允许伪装成图片 MIME |
| `maxMetaBytes` | `32768` | `meta` 序列化后 UTF-8 字节上限 |
| `orphanMinAgeMs` | `60000` | 后端无 DB 引用的孤儿 blob 与残留 `.tmp` 的物理删除宽限期（防并发写者竞态；`0` 表示即时物理删除） |
| `backend` / `backendKind` | 自动解析 `file` | `backend` 传自定义 `FileStoreBackend` 实例；`backendKind` 仅接受 `"file"`（未传实例却写 `"s3"` 等以 `002` 拒绝） |

未知顶层配置键或未知策略键一律 `002` 拒绝。

### 内置 kind 默认策略（`KNOWN_KINDS`）

`ttlMs` / `maxBytes` / `maxEntries` 的 `0` 表示关闭该项限制；`maxFileBytes` 必须为正整数。TTL 自 `asset.created_at` 起算，读取命中不续命。

| kind | `ttlMs` | `maxBytes` | `maxFileBytes` | `maxEntries` |
|---|---:|---:|---:|---:|
| `inbound-attachment` | 604800000（7 天） | 536870912（512 MiB） | 20971520（20 MiB） | 10000 |
| `image` | 2592000000（30 天） | 536870912 | 20971520 | 10000 |
| `sticker` | 0（不按龄淘汰） | 268435456（256 MiB） | 5242880（5 MiB） | 10000 |
| `audio` | 2592000000（30 天） | 536870912 | 52428800（50 MiB） | 5000 |
| `document` | 7776000000（90 天） | 1073741824（1 GiB） | 52428800（50 MiB） | 5000 |
| `generated` | 2592000000（30 天） | 536870912 | 52428800（50 MiB） | 5000 |
| `temp` | 86400000（24 小时） | 134217728（128 MiB） | 10485760（10 MiB） | 2000 |

`inbound-attachment` 为入站附件专用 kind（044）：适配器安全下载层把 QQ 入站附件以该 kind `put` 入库，并按消息引用 `retain`（`refKind:"message"`、`refId:msgId`）；无引用资产按 7 天 TTL 淘汰。URL 校验、下载、魔数与大小限制由适配器/安全下载层负责，本底座不触网、不接收 URL。

## 服务接口与保留语义

`FilesStoreService` 全部跨模块方法返回 Promise（`forScope` 与 `dispose` 见下）：

- `put({ kind, bytes | stream, filename?, contentType?, meta?, scopeId?, expectedSha256?, signal?, codec?, encrypt?, versionOf? })` → `{ ref, deduped }`。`deduped` 为真当且仅当本次写入前 `file` 行已存在。
- `get(ref, { signal? })` → `{ stream, contentType, size, sha256, filename? }`（流式读时校验；**调用方须消费到流正常 EOF 才算通过完整性校验**）。
- `getBytes(ref, { maxBytes?, signal? })` → `{ bytes, ... }`，内存上限默认 32 MiB（超限 `006`）。
- `stat(ref)` → `{ kind, filename?, contentType, size, sha256, createdAt, lastAccessAt, usageCount, meta?, quarantined }`；已隔离资产仍可 `stat`。
- `list({ kind?, olderThan?, limit? })` → `FileRef[]`，按 `created_at ASC, id ASC` 返回未隔离资产；`olderThan` 过滤 `createdAt < olderThan`；`meta` 过滤预留（传入非 `undefined` 报 `002`）。
- `retain({ ref, refKind, refId })` / `release({ ref, refKind, refId })`：幂等增删当前句柄 `owner` 名下、`refKind` 允许的 `usage` 行。
- `quarantine({ ref, reason })`：事务内将同 `sha256` 全部资产标隔离并写入持久 `filestore_blocklist`。不提供 `unquarantine` 接口；黑名单资产不可 `get`/`retain`，重放 `put`/`import` 以 `005` 拒绝。
- `sweep({ kind?, dryRun? })` → `{ removedFiles, removedAssets, freedBytes }`：`usageCount > 0` 的资产永不因 TTL/配额被删；无引用资产中已隔离项直接入选，普通项按 TTL 或超额从旧到新淘汰；`file` 与物理 blob 仅在零 `asset` 引用时删除。`dryRun` 零副作用且在状态不变时计数与真实执行严格一致。`put` 超配额以 `006` 拒绝并补偿清理本次新建且无引用的 blob，绝不在 `put` 内隐式淘汰其他资产。配额永不阻挡 `sweep`/`release`/`quarantine`。
- `stats()` → `{ files, assets, usages, bytes, perKind: { [kind]: { count, bytes } } }`（`bytes` 与 `perKind.bytes` 均为负载字节口径）。
- `verify({ ref, signal? })` → `{ ok, expectedSha256, actualSha256 }`，可对已隔离资产做取证核对（不返回字节）；blob 缺失返回 `{ ok: false, actualSha256: "" }` 并标记资产隔离（不拉黑 sha256，允许补回修复）。
- `export({ kind?, limit?, signal? })` / `import(stream, { preserveUsages?, signal? })`：流式 NDJSON（`roost.filestore-export` v1），`entry → bytes* → end` 严格状态机，单行上限 4 MiB，原始分块 ≤64 KiB 规范 base64。受限句柄的 `export` 只包含当前句柄可见且未隔离的资产，且每条资产的 `usages` 只保留 `usage.owner === handle.owner` 且 `refKind ∈ allowedRefKinds`（若设）的引用，不泄漏其他所有者的引用类型与原始 ID；根句柄保持全量导出。导入先做条目级权限预检（`kind` 的 `allowedKinds`/`unknownKindPolicy`、全部 `usages` 的 `allowedRefKinds`），再在单个事务内写入 `asset` 与全部 `usage` 行；任一步失败回滚该条目并清理本次新建且无引用的 blob/临时文件，不留下文件、资产或引用行；成功返回的 `importedUsages` 为实际新建的去重 usage 行数。导入在导入句柄 `owner` 下重建 `usage`（默认保留，`preserveUsages: false` 时不重建且不校验其 `refKind`）；单条目原子、批次不整体回滚，第 N 条失败时错误消息末尾只附已完整导入条数整数。归档 `entry` 携带 `owner` 或未知键以 `002` 拒绝。
- `onFileEvent(handler)` → `Promise<() => void>`：同步回调列表订阅 `created` / `deleted` / `quarantined` / `swept`（`swept` 仅含聚合计数，不含 `ref`），订阅者异常相互隔离。
- `forScope(options)` → 返回共享同一底层库的受限视图；视图 `dispose()` 只关闭该视图并退订其事件，根句柄 `dispose()` 关闭共享底层库与连接（根 `dispose()` 幂等，重复调用返回同一 Promise）。只有根句柄可指定 `owner`；受限句柄派生时省略 `owner` 继承原 `owner`，显式传入不同 `owner` 以 `002` 拒绝。派生链的每个权限维度只能保持或收窄：`allowedKinds`/`allowedRefKinds` 只能为父集合子集，`allowQuarantine`/`allowSweep` 不能在父句柄为 `false` 时请求 `true`，已绑定 `scopeId` 不可更改；放宽请求以 `007` 拒绝，旧句柄的权限与引用计数不受新派生影响。
- `dispose()`：阻断新调用（`010`）、中止在途操作、有界取消活动流并等待在途任务清理临时文件后关闭后端与数据库。

### 作用域权限矩阵（摘要）

`store.forScope({ owner, scopeId?, allowedKinds?, allowedRefKinds?, allowQuarantine?, allowSweep? })`：

- `put`：`kind` 须在 `allowedKinds` 内（未设则不限 kind）；句柄绑定 `scopeId` 时入参 `scopeId` 只能省略或与之相同（否则 `007`）。
- `get`/`getBytes`/`stat`/`verify`：可见性为 `kind ∈ allowedKinds`（或句柄未设 `allowedKinds` 不限 kind）或 `asset.owner === handle.owner`；资产存在但越权返回 `007`，不存在返回 `003`。
- `retain`/`release`：仅操作 `usage.owner === handle.owner` 且 `refKind ∈ allowedRefKinds`（若设）的行；任何模块都不能释放其他 `owner` 的引用。
- `quarantine`/`sweep`：默认拒绝（`007`），显式授权后可用；受限 `sweep` 只清理本 `owner` 的无引用候选（配额按本 `owner` 占用计算）。
- `list`/`export`：仅含该句柄可见且未隔离的资产；受限 `export` 的 `usages` 只保留本句柄 `owner` 且允许的 `refKind`，根句柄导出全部 `usage`；`import` 生成的资产与 `usage` 归属导入句柄 `owner`，并受导入句柄 `allowedKinds`/`allowedRefKinds` 约束。
- `forScope` 派生：仅根句柄可分配 `owner`；受限句柄继承原 `owner`，显式不同 `owner` 为 `002`；各权限维度只能收窄，放宽为 `007`。
- `onFileEvent`：只投递可见资产的 `created`/`deleted`/`quarantined`；`swept` 聚合事件对所有订阅者可见。

## MIME、文件名与 `meta` 边界

- `filename` 仅作展示，长度 1–255，拒绝 `/`、`\`、`..`、首点、尾点/尾空格、盘符、控制字符与 Windows 设备名（`CON`、`COM1` 等）；永不进入物理路径。
- `contentType` 须为小写裸 `type/subtype`（≤128 字符，无参数）；已知二进制 MIME 必须与魔数家族匹配（识别 PNG/JPEG/GIF87a+89a/WebP/BMP/AVIF/PDF/ZIP 及 OpenXML/EPUB/MP3/OGG/MP4），`text/*` 与 `application/json` 不得含 NUL 或二进制签名；不符或默认禁止的 HTML/SVG 报 `008`。
- `meta` 须为可 JSON 序列化的普通对象（拒绝循环、非有限数、`undefined` 属性、函数与非普通对象实例），保留原键序，UTF-8 ≤ `maxMetaBytes`；filestore 不解释 `meta`（含 `_v`），也不深合并到任何配置对象。`meta`、文件名、路径与内容字节绝不写入错误消息。

## 错误码

所有对外错误均为 `FileStoreError`（`name === "FileStoreError"`），不挂含敏感路径的原始 `cause`：

| code | 常量 | 含义 |
|---|---|---|
| `ROOST-E-FILES-001` | `IO_ERROR` | 存储/SQLite I/O 故障、schema 版本过新或损坏 |
| `ROOST-E-FILES-002` | `INVALID_INPUT` | 非法配置/参数/kind/`filename`/`contentType`/`meta` 或保留字段值 |
| `ROOST-E-FILES-003` | `NOT_FOUND` | `FileRef` 不存在，或底层 blob 文件缺失 |
| `ROOST-E-FILES-004` | `INTEGRITY_ERROR` | 读时哈希/尺寸/帧头不符、`expectedSha256` 不符或归档结构/base64 损坏 |
| `ROOST-E-FILES-005` | `QUARANTINED` | 资产已隔离或内容哈希命中黑名单（含重放拒绝） |
| `ROOST-E-FILES-006` | `QUOTA_EXCEEDED` | 超 `maxFileBytes`/`maxBytes`/`maxEntries` 或 `getBytes` 内存上限 |
| `ROOST-E-FILES-007` | `PERMISSION_DENIED` | 越权 kind/owner/scopeId/refKind 或未授权的隔离/清理操作 |
| `ROOST-E-FILES-008` | `MIME_MISMATCH` | 声明 MIME 与魔数不符、二进制伪装文本或禁止的 HTML/SVG |
| `ROOST-E-FILES-009` | `ABORTED` | 调用方 `AbortSignal` 主动取消 |
| `ROOST-E-FILES-010` | `STORE_CLOSED` | `dispose()` 后调用，或 `dispose()` 中止在途流/操作 |

## 演进预留与边界

| 方向 | 当前状态 | 接入方式 |
|---|---|---|
| 后端扩展（S3 等） | 已实现抽象与 `file` 后端 | 实现五方法 `FileStoreBackend` 注入 `backend`；多后端按 kind 路由可由调用方组合后端实现 |
| 压缩/加密 | 仅实现 `raw` 与 10B 头字段 | `codec: "zstd"` / `encrypt: true` 以 `002` 拒绝；非 0 codec/flags 读时 `004` 拒绝；后续压缩可包装后端，加密需新 ADR |
| kind 扩展 | 已实现开放集合 | `FileKind` 开放字符串 + `KNOWN_KINDS` 常量，无硬编码 `switch` |
| 元数据扩展 | 已实现 | `meta` JSON 与 `_v` 槽位原样保存 |
| 搜索/向量 | 仅预留 `list.meta` 字段 | 传入非 `undefined` 报 `002`；FTS/向量由后续搜索模块消费 `list`/`stat`/`get` 自建 |
| 事件/通知 | 本地同步回调已实现 | `onFileEvent` 订阅四类事件；后续可迁移到 kernel 事件总线 |
| 版本历史 | 仅预留 `versionOf` 字段 | 任何非 `undefined` 值以 `002` 拒绝 |
| 访问控制 | 已实现 owner/refKind/scope/kind 级 | `forScope` 与 `usage` 行归属隔离；per-scope 细粒度 ACL 后续 |
| 流式 I/O | 已实现 | `put`/`get` 全链路 `ReadableStream`，`getBytes` 有上限 |
| 保留策略扩展 | 四元对象已实现，回调预留 | `retentionPolicy` 函数回调传入即 `002`；后续优先声明式规则 |

当前 `manifest.platforms` 如实声明 `["node"]`：Android QuickJS 桥现有文本接口无二进制流桥，后续需在宿主原生侧实现流式 `FileStoreBackend` 后开放。
