---
id: ADR-0006
title: ADR-0006 文件管理底座（files.store@1）与内容寻址存储契约
lang: zh-CN
type: adr
status: active
updated: 2027-01-01
tags: [adr, filestore, storage, cas, security]
summary: 定义 files.store@1 文件管理底座的内容寻址 blob 布局、SQLite 三表索引、引用与 kind 保留策略、权限隔离、后端抽象与十项演进预留边界。
related: [ADR-0006-EN, CONV-BOUNDARIES, ROOST-PLAN-001]
---

# ADR-0006 文件管理底座（files.store@1）与内容寻址存储契约

## 背景

平台入站附件、图片、表情包、语音与模型生成文件需要统一的内容寻址存储、元数据索引、生命周期保留与权限边界。平台签名 URL 与 `file_reference` 会过期（Telegram MTProto `file-references` 官方规范、Discord CDN `ex`/`is`/`hm` 签名链接），平台 `file_id` 与 `file_unique_id` 不可互替也不能直接作为内容哈希（Telegram `PhotoSize` 与 TDLib `remoteFile` 文档），Koishi `ctx.assets` 解决转存但把网络下载与公网永久链接耦合在接口内，且其规范接口 `analyze(url)` 默认 sha1 与整段 `buffer`。Conduit issue #436 提出 `file` / `mxc` / `event reference` 三表草案与 `media/12/34/` 分片，后续 `next` 分支实现了 `is_blocked_filehash` 哈希黑名单、`FileInfo{creation,last_access,size}` 与文件系统/S3 后端抽象；matrix-media-repo 提供 `forKinds` 后端种类路由与哈希级 quarantine。本决策把上述经验收敛为平台中立、纯 Host API 访问的 `files.store@1` 契约与 `@roost/filestore` 参考实现。

契约类型位于 [packages/sdk/src/files.ts](../../packages/sdk/src/files.ts)，安全边界细则见 [R-010](../../rules/R-010-file-storage.md) 与 [boundaries](../conventions/boundaries.md)，上层规划定位见 [product-plan-v1.6](../plan/product-plan-v1.6.md)，运行时约束遵循 [ADR-0001](./0001-monorepo-and-kernel-contract.md)。

## 决策

### 1. 定位、服务契约与 L1 依赖边界

- 包名 `@roost/filestore`，模块名 `filestore`，`kind: "storage"`，`provides: ["files.store@1"]`，`permissions: ["storage", "fs:data"]`，`platforms: ["node"]`；`CONTRACTS.filesStore = "files.store@1"`。
- `filestore/src` 不导入任何 `node:*` 模块或第三方包，`dependencies` 仅 `@roost/kernel`、`@roost/sdk` 的 `workspace:*`；不依赖 Node `Buffer`，二进制处理只用 `Uint8Array`/`DataView`/`ReadableStream` 等 Web/ECMAScript 标准。
- SQL 通过 `host@1` 的 `host.sql.open(dbFile)` 打开独立数据库（默认 `filestore/files.sqlite`，经 `host-node` `resolveDataPath` 限制在实例 `dataDir` 内）；不读写 `storage-sqlite` 的表。二进制 blob 后端经 `FileStoreBackend` 注入；Node 端默认 `file` 后端由 `@roost/host-node` 的 `createNodeFileBackend` 提供（也可由宿主在 `host.createFileBackend` 上提供）。
- `put` **只接受 `bytes` 或 `stream`**，不接受 URL，不在模块内发起网络下载。URL 白名单、HTTPS、SSRF 与重定向防护、下载超时属于适配器/附件获取层职责；`filestore` 内不触网。同理 `filestore` 不提供公网永久 HTTP URL，`FileRef` 是否以及如何经 HTTP 对外服务由后续 UI/HTTP 模块按权限代理。
- 嵌入与移动边界：Android `host-android` 当前 QuickJS-ng 桥（`__roost_fs_*`/`__roost_sha256(text)`）只支持 UTF-8 字符串文本 IO，且 JS 内存上限为 16 MiB，不具备大二进制流桥。故 `manifest.platforms` 如实声明 `["node"]`；Android/iOS 后续在宿主原生层实现流式 `FileStoreBackend`（原生侧算 sha256 与写流，只跨桥传哈希字符串/key）并桥接 `ReadableStream` 后开放。

### 2. 存储布局与 blob 物理格式

- 目录布局（相对实例 `dataDir`）：
  - SQLite：`<dataDir>/filestore/files.sqlite`（可通过 `dbFile` 改配，但必须为相对路径且不越出 `dataDir`）。
  - blob：`<dataDir>/filestore/blobs/<sha256 前两位>/<sha256 第 3-4 位>/<完整 64 位小写 sha256>`，例如 `filestore/blobs/aa/bb/aabb...`。
  - 临时文件：`<dataDir>/filestore/blobs/.tmp/<uuid>.tmp`，与最终路径同文件系统，采用 `pid/随机` 无关的全局 UUID 名，禁止固定 `.tmp` 名。
- 分片为前 2 + 次 2 个十六进制字符（2/2 hex），一级目录最多 256 个、二级目录最多 65536 个，与 Conduit #436 `media/12/34/`、matrix-media-repo `ab/cd/`、Synapse `aa/bb/` 一致。blob 文件名只含内容哈希，不含原始文件名、平台 ID 或路径。
- 物理 blob 文件格式（共 10 字节头 + 负载）：
  - `magic(4B)` = ASCII `"ROFS"`（`0x52 0x4F 0x46 0x53`）
  - `version(u8)` = `1`（偏移 4）
  - `codec(u8)` = `0` 表示 `raw`；`1` 预留 `zstd`（本版本读取到非 `0` 一律拒绝）（偏移 5）
  - `flags(u32 BE)` = `0`（偏移 6–9，大端序；任何非零 flag 视为必需特性未支持而拒绝）
  - 后接完整负载字节。
- `file.sha256` 与 `file.size` 均对应**逻辑负载**（不含 10 字节头、未压缩、未加密）。采用「先哈希后压缩/加密」口径，与 Borg `id_hash`、OSTree 未压缩内容哈希和 restic 明文 storage ID 一致。
- 头校验由 `@roost/sdk` 纯函数 `encodeBlobHeader`/`parseBlobHeader` 单一实现；后端在写盘后原子落位、读取开始与流读取阶段分层校验，`filestore` 在读流 EOF 独立重算负载 SHA-256 并核对 `file.size`（双层防御，不信任单一后端返回值）。

### 3. SQLite 三表索引模型与迁移

遵循 `docs/conventions/naming.md` 的 `<module>_<name>` 表前缀规则，三表物理表名为 `filestore_file`、`filestore_asset`、`filestore_usage`（对应逻辑模型 `file` / `asset` / `usage`），另设一张治理表 `filestore_blocklist` 存放持久化 `sha256` 黑名单。表结构（草案冻结版）：

| 表 | 列与约束 |
|---|---|
| `filestore_file` | `sha256 TEXT PRIMARY KEY`；`size INTEGER NOT NULL`；`created_at INTEGER NOT NULL`；`last_access_at INTEGER NOT NULL` |
| `filestore_asset` | `id TEXT PRIMARY KEY`（`FileRef`）；`kind TEXT NOT NULL`；`filename TEXT`（可空）；`content_type TEXT NOT NULL`；`sha256 TEXT NOT NULL REFERENCES filestore_file(sha256) ON DELETE RESTRICT`；`owner TEXT NOT NULL`；`scope_id TEXT`；`created_by TEXT NOT NULL`（来源 JSON：`owner` 与可选 `scopeId` 的确定性编码）；`meta TEXT`（可空 JSON）；`quarantined INTEGER NOT NULL DEFAULT 0`；`quarantine_reason TEXT`；`created_at INTEGER NOT NULL` |
| `filestore_usage` | `owner TEXT NOT NULL`；`ref_kind TEXT NOT NULL`；`ref_id TEXT NOT NULL`；`asset_id TEXT NOT NULL REFERENCES filestore_asset(id) ON DELETE RESTRICT`；`created_at INTEGER NOT NULL`；`PRIMARY KEY (owner, ref_kind, ref_id, asset_id)` |
| `filestore_blocklist` | `sha256 TEXT PRIMARY KEY`；`reason TEXT NOT NULL`；`created_at INTEGER NOT NULL` |

- 索引：`asset(sha256)`、`asset(kind, created_at)`、`asset(owner)`、`asset(scope_id)`、`usage(asset_id)`。所有 SQL 语句参数全部绑定 `?`；唯一非绑定值 `PRAGMA busy_timeout` 只接受校验过的 `0..60000` 整数，禁止任何字符串插值。
- 组合键全部使用 SQLite 原生多列主键，不拼接分隔符字符串（满足 R-006 无碰撞复合键要求）；`retain`/`release`/`usageCount` 基于行存在性而非可变整数计数器，天然幂等且不出现负引用计数。
- FK 行为：`PRAGMA foreign_keys = ON`；`usage` 存在时不能删 `asset`（`RESTRICT`），`asset` 存在时不能删 `file`（`RESTRICT`），由数据库硬约束兜底引用安全。
- Schema 版本与迁移遵循 `storage-sqlite` 的模块级记录模式：在 `roost_schema_migrations` 记录 `module = 'filestore'`、`version = 1`（同时维护 `PRAGMA user_version` 不小于模块版本时取两者判断），迁移检查与 DDL 在单个 `BEGIN IMMEDIATE` 事务内完成；遇到高于支持版本（`FILESTORE_SCHEMA_VERSION = 1`）的库立即关闭连接并拒绝打开，保留原文件不修改。数据库打开同时确保 WAL、`foreign_keys = ON`、`busy_timeout`（默认 5000 ms，可配 `0..60000` 整数）。

### 4. 三层引用、保留与配额策略

- 一次 `put` 创建一个新的 `asset` 行与新的不透明 `FileRef`（`fil_` + 32 位小写十六进制随机 UUID 段），同一内容再次 `put` 复用同一 `file` 行与同一物理 blob，但产生独立 `FileRef`。返回值 `deduped` 表示该内容 blob 在本次 `put` 之前是否已存在。
  - 这样不同 `kind`/`meta`/`filename` 的同字节文件逻辑独立而物理去重（对齐 Telegram `file_id` 与 `unique_id` 分离、Perkeep schema 与 blob 分离、Paperless 逻辑文档与内容哈希分离）。`file` 被 `asset` 引用的数量即其逻辑引用数（① 中“引用计数 +1”）。
- 保留规则严格挂在 `usage` 上：
  - `usageCount > 0`（至少一条 `usage` 行）的 `asset` 永不因 TTL 或配额被 `sweep` 淘汰。
  - 无 `usage` 行的 `asset` 可被淘汰：普通未隔离 `asset` 按所属有效 `kind` 策略的 `ttlMs`（以 `asset.created_at` 起算；`last_access_at` 更新只用于信息展示与排序候选参考，不续 TTL 命，避免热文件永不淘汰语义歧义）判定超龄；超额时 `sweep` 仅对 `usageCount === 0` 的候选按 `created_at ASC, id ASC` 从旧到新淘汰直到满足 `maxEntries`/`maxBytes`。
  - 已隔离（`quarantined = 1`）且无 `usage` 的 `asset` 在 `sweep` 中直接列为清理候选（黑名单已落 `filestore_blocklist`，物理清理不会解除防重放）。
  - `file` 仅在没有任何 `asset` 引用其 `sha256` 时删除（同事务 `NOT EXISTS` 复核 + FK `RESTRICT` 兜底）。`freedBytes` 与 `stats().bytes` 均按被删/现存 `file.size`（逻辑负载字节）汇总。
- `ttlMs`/`maxBytes`/`maxEntries` 中数值 `0` 表示关闭该项限制，`maxFileBytes` 必须为 `> 0` 安全整数；负数、小数、`NaN`、无穷大一律 `002` 拒绝。
- 策略优先级：内置 kind 默认 < `defaultKindPolicy`（全 kind 覆盖项）< `kinds[kind]`（单 kind 覆盖项）。配置键名严格白名单校验（未知策略键或未知配置键一律 `002`），策略映射使用无原型对象并 `Object.hasOwn` 查找，防原型链污染。
- 内置默认策略（`DEFAULT_KIND_POLICIES`，文档同步公开）：

| kind | `ttlMs` | `maxBytes` | `maxFileBytes` | `maxEntries` |
|---|---:|---:|---:|---:|
| `inbound-attachment` | 604800000（7 天） | 536870912（512 MiB） | 20971520（20 MiB） | 10000 |
| `image` | 2592000000（30 天） | 536870912 | 20971520 | 10000 |
| `sticker` | 0（不按龄淘汰，靠 usage/配额） | 268435456（256 MiB） | 5242880（5 MiB） | 10000 |
| `audio` | 2592000000 | 536870912 | 52428800（50 MiB） | 5000 |
| `document` | 7776000000（90 天） | 1073741824（1 GiB） | 52428800 | 5000 |
| `generated` | 2592000000 | 536870912 | 52428800 | 5000 |
| `temp` | 86400000（24 小时） | 134217728（128 MiB） | 10485760（10 MiB） | 2000 |

- `FileKind` 为开放字符串集合（`... | (string & {})`），`KNOWN_KINDS` 常量列出上表 7 个内置值；kind 名必须匹配 `/^[a-z][a-z0-9-]{0,63}$/`，否则 `002` 拒绝。未知但格式合法的 kind 按 `unknownKindPolicy` 处理：默认 `"temp"` 使用解析后的 `temp` 策略（含 `kinds.temp` 与 `defaultKindPolicy` 合并结果；若 `kinds[kind]` 存在再叠加），`"reject"` 在 `put` 时以 `002` 拒绝。`unknownKindPolicy: "reject"` 只限制新 `put`，存量未知 kind 的 `get`/`sweep` 仍使用回退策略可正常读取与清理，避免历史数据卡死。代码不做针对已知 kind 的穷举 `switch`。
- `put` 配额拒绝语义（任务负向矩阵 ③）：
  - `maxFileBytes` 在流式写入临时文件时逐块硬检查（流式累计超限立即停止、取消 reader 并删 tmp，拒绝码 `006`）。
  - `maxBytes`（该 kind 全部现存 asset 的 `SUM(file.size)`）与 `maxEntries`（该 kind 全部现存 asset 行数）在流写前预检与提交前事务内复核；若加入后将超限，`put` 以 `006` 拒绝并补偿清理本次新建且无引用的 blob，**不隐式删除其他资产**；清理只能由显式 `sweep`（支持 `dryRun`）完成。
  - 配额只在 `put` 增占用时检查；`sweep`、`release`、`quarantine` 永不被配额阻挡（借鉴 Borg「删除必须能在满配额下恢复」原则）。
  - `put` 不做 `sweep` 内联清理；`sweep` 默认零后台定时器（谁定时调用由上层调度模块决定），`dryRun` 与正式执行在状态不变时返回严格一致的计数。

### 5. 写入顺序、并发与崩溃一致性

- 写顺序（restic 不变量与 Paperless 稳定写入启发）：**流式写临时文件并 fsync → 算 sha256、查黑名单 `accept` 与 `expectedSha256`（均在最终提交前完成）→ 原子无覆盖落位 CAS blob → 单个 `BEGIN IMMEDIATE` 同步事务复核黑名单、配额并写 `file`/`asset` 行 → 事务提交后才返回成功**。
- 原子落位无覆盖：`fs.link(tmp, final)`（NTFS 与 POSIX 均支持，目标存在时 `EEXIST`）为首选；不支持硬链接的文件系统回退 `copyFile(tmp, final, COPYFILE_EXCL)`。若 `final` 已存在：必须是普通非符号链接文件且存储尺寸一致，否则拒绝而不覆盖；任何情况下**绝不覆盖已有 blob**（吸取 Signal #14912 先删后写导致快照丢文件的教训，以及 dsh-roost `atomic.ts` 固定 tmp 名双写者互盖的教训）。
- 失败补偿：提交 `file`/`asset` 事务失败或复核未通过时，若该 `sha256` 无任何 `asset` 引用且本次写入未复用其他有效引用，立即尽力删除新建 blob；所有写路径 `finally` 清理临时文件。进程崩溃留下的无 DB 行孤儿 blob 由 `sweep` 按 `mtimeMs <= now - orphanMinAgeMs`（默认 60 秒宽限期，借鉴 OSTree `--keep-unreferenced-younger-than` 防并发写者竞态）回收；`sweep` 先提交删除 DB 引用的事务再删后端 blob（崩溃最坏只留孤儿 blob，绝不留下活 asset 指向缺失 blob 的悬挂引用）。
- 并发互斥：单实例内 `put` 与 `sweep` 经同一 Promise 链串行互斥执行（不持 SQLite 事务跨 `await`！SQL 事务只在纯同步段内开启与提交/回滚）。多实例/多进程共用同一 SQLite 文件时由 WAL + `busy_timeout` + `BEGIN IMMEDIATE` 写锁与硬 FK 保证；`retain`/`release`/`quarantine` 的读写校验在单个同步 SQL 块/事务内完成。
- `sweep` 空目录清理由后端处理时仅删空目录、遇非空即停；`backend.list(prefix)` 只接受 `""` 或 1–4 位 hex 前缀。

### 6. 保留隔离（quarantine）与读时哈希校验

- `quarantine({ ref, reason })`：
  - 原子事务内：写入/更新 `filestore_blocklist(sha256)`，并将所有共享该 `sha256` 的 `asset` 行标记 `quarantined = 1` 与脱敏截断后的 `quarantine_reason`（理由去控制字符、≤512 字符；事件与日志中的摘要再限 ≤120 字符）。
  - `sha256` 黑名单与 `file`/`asset` 表生命周期解耦，永久保留防重放记忆：后续任何 `put`/`import` 该内容（哪怕原 asset 已被 `sweep` 删除）都在提交 blob 前或提交后事务内拒绝（`ROOST-E-FILES-005`），不创建 `asset`。
  - `get` 和 `retain` 同时检查 `asset.quarantined` 与 `sha256` 是否在黑名单/进程内黑名单集合中，命中即拒绝（005）。`stat` 仍可读取并返回 `quarantined: true` 供审核与运维查询；`list` 默认不返回已隔离资产。
  - 不提供面向模块的 `unquarantine` API（防止被攻破模块自助洗白黑名单）；解除黑名单需管理员直接运维操作或后续独立管理契约。
- 读时校验：`get` 返回的流在 EOF 前逐块重算负载 SHA-256 并核对字节数：
  - 流式语义声明：调用方必须消费到流正常结束才获得完整完整性保证（未读完即放弃不能视为校验通过）；字节数超 `file.size` 时在超出的块入队前立即失败。
  - 发生哈希不符、尺寸不符、头部非法（version/codec/flags/magic 异常）时：先同步执行隔离流程（`filestore_blocklist` 持久化 + 同 sha256 资产隔离 + 进程内 `blockedSha256` 集合兜底（即使 DB 写失败进程内也立即拒绝）+ 发 `quarantined` 事件），再以 `004` 终止流，不崩溃进程。
  - 底层 blob 文件缺失：返回可读 `003`/`004` 错误并标记相关资产隔离（`reason` 记录 `missing-blob`），但不把 sha256 永久写入黑名单（允许管理员补回正确内容后恢复，且不阻断同哈希重传修复）。
  - `verify({ ref })` 独立完整读取负载做哈希核对，返回 `{ ok, expectedSha256, actualSha256 }`（文件缺失返回 `ok:false, actualSha256:""`；不符同样触发隔离拉黑）；`verify` 允许对已隔离资产做取证校验但不返回内容字节。

### 7. MIME 魔数与元数据安全

- `filename` 仅为展示元数据：非空时长度 `1..255` 字符，拒绝 `/`、`\`、NUL 与控制字符（U+0000–U+001F、U+007F–U+009F）、`..`、以 `.` 开头的隐藏/遍历名及 Windows 盘符模式（`^[A-Za-z]:`）。它**永不参与物理路径拼接**。
- `contentType` 须为小写裸 `type/subtype`（正则白名单，非小写、含 `;` 参数或空白、超长（>128）一律返回 `002`）。
- 魔数嗅探只读取流前部小缓冲（有界前缀缓冲，随流原样回放，不丢字节、不整文件入内存）：识别 PNG、JPEG、GIF、WebP、BMP、AVIF（`ftyp` 品牌 `avif`/`avis`）、PDF、ZIP（兼容 OpenXML 容器家族）、MP3（ID3 / 帧同步，JPEG 优先判）、OGG（OggS）、MP4 容器（`ftyp`，兼容 `video/mp4`、`audio/mp4`、`video/quicktime`）。
  - 声明具体已知二进制 MIME 时必须与魔数家族匹配（如 `image/png` 声明遇到 JPEG/PDF/HTML → `ROOST-E-FILES-008`），绝不信任扩展名。
  - `text/*` 与 `application/json` 声明时前缀不得含 NUL 字节或为已知二进制头（防二进制伪装成文本进入模型上下文）。
  - 活跃内容默认拒绝（`allowActiveContent` 默认 `false`）：检测到 `<!doctype html`、`<html`、`<script`、`<svg`、`<?xml ... <svg` 等 HTML/SVG 标记，或声明 `text/html`/`image/svg+xml`，一律以 `008` 拒绝；`allowActiveContent: true` 也只允许显式声明与嗅探标记匹配（或未声明但按嗅探归为对应类型）的 `text/html`/`image/svg+xml` 内容，不允许伪装成 `image/png` 等图片类型（对齐 Conduit `is_safe_inline_content_type` 与 MMR CVE-2023-41318 教训）。
- `meta` 必须是普通 JSON 对象（`[key: string]: unknown`，非数组/null；若传必须可 `JSON.stringify` 序列化且无循环），序列化 UTF-8 长度 ≤ `maxMetaBytes`（默认 32768），否则 `002`。filestore 不解释内容并原样保存返回；`meta._v` 为消费方 schema 版本槽位。存储与读取不将 `meta` 深合并到任何配置/全局对象上（防原型污染）。`meta` 内容绝不写入错误消息或日志。
- 接口方法不接收外部任意磁盘路径参数；`FileRef` 只做正则校验后作 SQL 参数查询，sha256 只接受 `/^[0-9a-f]{64}$/`。后端层对每个 key 映射路径逐级 `lstat` 检查并拒绝符号链接/junction（`isSymbolicLink()`），`open` 使用 `O_NOFOLLOW`（可用平台），`FileHandle` 以 `fstat` 确认为普通文件后读取（防 TOCTOU 与目录 junction 逃逸）。

### 8. 权限与隔离模型（三档 + `refKind`/`owner` 粒度）

- 物理隔离：per-instance `dataDir` 唯一数据库与 `blobs` 目录；逻辑隔离：`owner`（模块/主体标识）、`scope_id`（如 `resolveScopeId` 生成的 `scp2_...`）、`kind` 三重维度。
- 根句柄（runtime/可信装配默认）拥有全部 kind 访问、全量 `sweep` 与 `quarantine` 权限；`store.forScope(options)` 返回受限 `FilesStoreService` 视图（共享底层库与连接，视图 `dispose()` 仅失效该视图，不关闭共享底层库；根句柄 `dispose()` 关闭全部）：

| 操作 | 根句柄（实例/runtime） | 受限句柄 `forScope` |
|---|---|---|
| `put` | 任意合法 kind（`scopeId` 可指定） | `kind` 必须在 `allowedKinds` 内（未设 `allowedKinds` 则不限 kind 但仍限 `owner`）；若句柄绑定了 `scopeId`，入参 `scopeId` 只能省略或与之相同（防伪造来源 scope） |
| `get` / `stat` / `getBytes` / `verify` | 全部 | `kind ∈ allowedKinds` **或** `asset.owner === handle.owner`（“授权 kind 或自有文件”）；不可见资产一律 `007`（对外不区分是否存在以免探测）或 `003`（本实现统一 `007` 仅当资产存在但越权、不存在返回 `003`，避免泄露存在性的极端探测场景由外层适配器统一映射） |
| `retain` | 任意合法 `refKind`/`refId`（`owner` 取句柄 owner） | 额外要求 `refKind ∈ allowedRefKinds`（若配置）；写入 `usage.owner = handle.owner`；不可 pin 已隔离资产（005） |
| `release` | 仅能删 `usage.owner === handle.owner` 的行（根句柄 owner 默认为 `runtime`） | 仅能删 `owner = handle.owner` 且 `refKind` 被允许的行；**任何模块都无法 release 其他 `owner` 的 usage** |
| `quarantine` | 允许 | 默认拒绝（`007`），仅当 `allowQuarantine: true` 显式授予且目标资产对该句柄可见时允许 |
| `sweep` | 允许（含全 kind 与全局孤儿回收） | 默认拒绝（`007`）；`allowSweep: true` 时只清理 `owner = handle.owner` 的无引用候选资产及对应无引用 `file`/blob，不触碰其他模块资产 |
| `list` | 按过滤条件 | 只返回该句柄可见（`kind` 允许或自有）且未隔离的 `FileRef` |
| `export` | 全部（可按 kind 过滤） | 只导出该句柄可见资产；导入资产的 `owner` 强制为导入句柄的 `owner`（不可从归档伪造 `owner`） |
| `onFileEvent` | 接收本实例全部事件 | 订阅者与该句柄绑定：只收到其可见资产的 `created`/`deleted`/`quarantined` 事件；`swept` 仅含聚合计数不含其他租户 ref（防跨作用域事件泄漏） |

- 模块卸载时业务应解除自己创建的 `usage`（`release`），root `dispose` 释放服务与数据库；模块级 `filesStoreModule` 提供 `files.store@1` 服务并遵循 R-007 原子生命周期（任何初始化失败关闭已打开的 DB 句柄，不注册半成品服务）。

### 9. 后端抽象（`FileStoreBackend`）与 S3 预留

- 接口（全部返回 Promise，定义于 SDK）：
  - `name: string`（内置 `"file"`；后续 `"s3"` 等）。
  - `put(stream: ReadableStream<Uint8Array>, options?: BackendPutOptions): Promise<BackendPutResult>`，返回 `{ key, size, storedSize, deduped, committed }`（`size` 为负载字节数，`key` 为 sha256，`committed:false` 仅在 `accept` 预提交否决时出现）。
  - `get(key, options?): Promise<{ stream: ReadableStream<Uint8Array>; size: number } | undefined>`（流只含负载，头已校验剥离）。
  - `delete(key): Promise<void>`（幂等，key 不存在不报错，拒绝父目录符号链接）。
  - `stat(key): Promise<{ size, storedSize, mtimeMs } | undefined>`（`size` 为负载字节数）。
  - `list(prefix?: string): Promise<string[]>`（返回 sha256 key 列表，升序，只列合法 64 hex 普通文件）。
- 后端持久化带 10 字节头的帧格式并计算负载 sha256；`filestore` 服务层对 `put` 返回的 `key`/`size` 也会用纯 TS 流式 `Sha256` 交叉核对，后端虚报哈希或尺寸立即按 `004` 拒绝并清理未引用 blob。
- `FileStoreModuleConfig` 指定 `backendKind: "s3"` 而未提供自定义 `backend` 实例时以 `002` 显式拒绝（不为未到需求引入 S3 SDK）；传入自定义 `backend` 实例（含调用方自写的按 kind 路由包装后端）现在即可接入，`filestore` 只校验其五方法齐备。

### 10. 十项演进预留边界（本任务实现 vs 仅契约预留）

| 演进方向 | 本任务状态 | 冻结契约与后续接入方式 |
|---|---|---|
| 后端扩展（S3/云同步/多节点） | ✅ 实现接口抽象与 `file` 默认后端 | `FileStoreBackend` 五方法齐备；`backendKind`/`backend` 可注入。`s3` 后端后续作为独立包/实例实现该接口注入即可，不改 `FileRef` 或三表语义 |
| 压缩/加密 | 📋 契约预留（部分实现 raw） | `PutOptions.codec` 实现 `"raw"`，其他值（含 `"zstd"`）`002` 拒绝；`encrypt` 仅 `undefined`/`false` 允许（显式请求不加密即实际行为），`true`/非布尔 `002` 拒绝。blob 10B 头已写入 `version/codec/flags`，读取非 0 codec 或非 0 flags 以 `004` fail-closed。后续压缩可插包装后端，加密须先新 ADR 定哈希/密钥/nonce 口径 |
| kind 扩展 | ✅ 实现 | `FileKind` 开放集合 + `KNOWN_KINDS` 常量；未知合法 kind 默认按 `temp` 策略（`unknownKindPolicy: "reject"` 可拒绝新 put）；无硬编码 `switch` |
| 元数据扩展 | ✅ 实现 | `meta: FileMeta`（`[key: string]: unknown`，含 `_v?: number`），filestore 不解释内容、按原文 JSON 持久化与返回，限 `maxMetaBytes` |
| 搜索/向量索引 | 📋 契约预留 | `ListOptions` 当前实现 `kind`/`olderThan`/`limit`；`meta` 过滤字段存在但传入非 `undefined` 一律 `002` 拒绝（禁止静默忽略过滤条件造成越权返回全集）。FTS/向量由后续搜索模块消费 `stat`/`list`/`get` 自建索引，filestore 不 own 搜索 |
| 事件/通知 | 📋 契约预留（本地实现，总线后续） | `onFileEvent(handler): Promise<() => void>` 订阅 `created`/`deleted`/`quarantined`/`swept` 四类事件；实现为同步回调列表逐个同步调用并隔离订阅者异常，返回同步取消函数；后续可改为 kernel 事件总线（事件名如 `file.created`，跨 worker 走异步事件） |
| 版本历史 | 📋 契约预留 | `PutOptions.versionOf?: FileRef` 字段存在；任何非 `undefined` 值一律 `002` 拒绝。未来版本链需另加 `asset_group`/版本列与新 ADR |
| 访问控制 | ✅ 实现（scope/kind/owner/refKind 级） | `retain`/`release` 以 `owner`（行归属）+ `refKind`（`allowedRefKinds` 权限粒度）隔离，每模块只能管理自己的 `usage`；kind 配额由 runtime 配置控制；per-scope 细粒度 ACL 后续扩展 |
| 流式 I/O | ✅ 实现 | `put` 支持 `stream`（也支持 `bytes` 便捷入参，二者恰好传一）；`get` 返回 `ReadableStream`；`getBytes` 为带 `maxBytes` 上限的内存便捷读取；大文件流式写临时文件不整载入内存；`export`/`import` 采用有界行 NDJSON 分块 base64 流（行缓冲上限防 OOM） |
| 保留策略扩展 | ✅ 实现 TTL/配额对象 + 📋 回调预留 | 每 kind 独立 `{ ttlMs, maxBytes, maxFileBytes, maxEntries }` 可配；`retentionPolicy?: (entry) => boolean` 字段预留，传入任何非 `undefined` 值以 `002` 拒绝（后续若开放需限制为声明式规则或有界纯函数） |

### 11. 错误码契约（`ROOST-E-FILES-NNN`）

所有对外错误为 `FileStoreError`（`name = "FileStoreError"`，带 `code`）。错误 `message` 使用固定脱敏模板与静态安全细节，**绝不包含原始文件名、路径、URL（含 query/签名）、`refId`、`meta` 内容、文件字节、原始 SQL 参数或未脱敏底层 OS/数据库错误 message**，也不把携带敏感路径/原始响应的 `cause` 挂到对外错误上（R-009 全表面脱敏）。

| code | 常量键 | 语义 |
|---|---|---|
| `ROOST-E-FILES-001` | `IO_ERROR` | 磁盘满、只读、文件/数据库 IO 失败或底层存储异常（写失败清理 tmp，不假报成功） |
| `ROOST-E-FILES-002` | `INVALID_INPUT` | 配置非法、kind 注入字符、未知配置/策略键、保留字段未支持值、非法 filename/contentType/meta、非法 limit/scopeId 参数 |
| `ROOST-E-FILES-003` | `NOT_FOUND` | 指定 `FileRef` 不存在 |
| `ROOST-E-FILES-004` | `INTEGRITY_ERROR` | 读时 sha256 或 size 不符、blob 头损坏/未知版本/codec/flags、`expectedSha256` 或导入校验不符、导入结构损坏 |
| `ROOST-E-FILES-005` | `QUARANTINED` | 资产已隔离或内容 sha256 命中黑名单（get/retain/put 重放） |
| `ROOST-E-FILES-006` | `QUOTA_EXCEEDED` | 超 kind `maxFileBytes`、`maxBytes` 或 `maxEntries` 配额 |
| `ROOST-E-FILES-007` | `PERMISSION_DENIED` | 越权 kind/owner/scopeId/refKind 访问，或未授予 `allowQuarantine`/`allowSweep` 的受限操作 |
| `ROOST-E-FILES-008` | `MIME_MISMATCH` | 声明 MIME 与魔数不符、二进制伪装文本或默认禁止的 HTML/SVG 活跃内容 |
| `ROOST-E-FILES-009` | `ABORTED` | 调用方 `AbortSignal` 主动取消流/导出/导入 |
| `ROOST-E-FILES-010` | `STORE_CLOSED` | `dispose()` 后调用或底层句柄已关闭（dispose 中止在途流时使用） |

### 12. `export` / `import` 往返契约（负向矩阵 ⑫）

为覆盖可移植备份/迁移与用户数据权利（规划 §2.27）及负向矩阵 ⑫，服务提供流式导出导入：

- `export(options?)` 返回 `ReadableStream<Uint8Array>`，产出 UTF-8 NDJSON：
  - 首行 `{"type":"header","format":"roost.filestore-export","version":1,"createdAt":...}`；
  - 每个资产依次是一条 `{"type":"entry","kind":...,"filename"?,"contentType":...,"sha256":...,"size":...,"meta"?,"usages":[{"refKind","refId"}]}` 行、若干 `{"type":"bytes","b64":"..."}` 分块行（每块原始字节 ≤ 64 KiB）与一条 `{"type":"end"}` 行。行内不含 `owner`（归属由导入侧决定）。导出只读活跃可读资产并复用带哈希校验的读取流（哈希损坏则导出失败并报错，绝不把坏字节伪装成好归档导出）。
- `import(source, options?)` 逐行流式解析（单行最大 4 MiB，超过即 `002` 拒绝防 OOM）：
  - 严格校验 `format` 与 `version === 1`（未知版本 `002` 拒绝）；严格按 `entry → bytes* → end` 状态机解析，禁止跨条目串流、长度/哈希与声明不符或尾随垃圾（多余字节并入 sha256 校验失败）。
  - 每条目把 base64 流解码为负载流调用本句柄 `put`（继承黑名单、MIME 校验、`expectedSha256`、配额与权限检查），创建新的 `FileRef`；按 `preserveUsages`（默认 `true`）把原 `usages` 在导入句柄 `owner` 名下重新 `retain`（不导入他模块 `owner`）。导入成功计数 `{ importedAssets, importedUsages }`；若中途第 N 条失败，已完成的前 N-1 条各自完整提交（单条目原子、批次不整体回滚），抛出的错误消息只带整数已导入计数，不含条目内容。
  - 往返一致性保证：对未隔离可读资产执行 `export` → 在干净实例或独立命名空间 `import`，资产的 `kind`/`filename`/`contentType`/`size`/`sha256`/`meta` 与负载字节逐字节一致，内容 `sha256` 不变且底层 blob 去重共享，默认保留 `refKind`/`refId` 对应的 usage 引用计数。

### 13. 生命周期与资源清理（R-007 / R-009）

- 模块 `filesStoreModule`（`inject: [CONTRACTS.host]`）：若 `ctx.has(CONTRACTS.filesStore)` 已存在则拒绝重复注册（抛 `002` 冲突错误，不覆盖他人服务）；`apply` 内任何初始化/建表/服务创建异常均关闭已打开的 DB 句柄后重抛；成功 `ctx.provide` 返回 disposer，卸载时先移除服务再 `await service.dispose()`（防卸载后仍有新调用进入正在关闭的服务）。
- `FileStore.dispose()` 幂等（重复调用返回同一已完成 Promise）：标记 disposed 立即阻断新调用（010）→ 清空事件订阅列表 → 对所有活动流 reader 发起不阻塞的尽力 `cancel`（同时中断内部取消信号，使阻塞在 `reader.read()` 的循环及时退出并 `finally` 释放 reader 与临时文件）→ 关闭本实例拥有的 `HostDatabase`（WAL checkpoint/关闭由 SQLite 完成）→ 所有 Promise 落定，不残留 timer、DB 句柄或 `.tmp` 文件。
- 等待/取消边界：外部 `AbortSignal` 取消抛 `009`；`reader.cancel()` 包装最多 200 ms 超时竞速并 `finally` 清定时器（超时定时器绝不残留）；后端写临时文件失败（ENOSPC/EROFS/EPERM）时关句柄、尽力 `rm` tmp，抛脱敏 `001`。

## 备选方案与否决理由

1. **单层哈希键直返（`FileRef = sha256`）**：否决。把内容哈希暴露给上层后无法隐藏物理寻址、无法让同字节的 `image` 与 `sticker` 拥有独立 kind TTL/meta，也无法区分逻辑删除与内容存活；改用独立随机 `FileRef` + `sha256` 外键（Conduit `mxc` ↔ `file` 双层思路）。
2. **Conduit #436 全局 `file` TTL 到龄即删 `file` 再清悬挂 `mxc`**：否决。可能在 `mxc` 仍被消息引用时删掉底层文件，也无法按 `kind` 设置差异化保留；改为只在 `usageCount === 0` 时按 kind TTL/配额淘汰 `asset`，有 `usage` 即钉住。
3. **文件存入 SQLite BLOB 列**：否决。SQLite 页膨胀、VACUUM/备份 IO 重、大事务锁表，且与 Signal SQLCipher+独立文件实践相悖；SQLite 只存元数据索引。
4. **自研 JSON 快照 + JSONL WAL（dsh-roost `image-refs` 模式）**：否决。手写双写截断/快照合并与崩溃恢复复杂，还需备份时区分 WAL；SQLite 自带 WAL 与事务已提供等价能力。
5. **CDC 分块（restic Rabin / casync、Borg buzhash）与 pack 打包**：否决。聊天图片/表情包/文档文件级去重已消除主要重复，CDC 需要滚哈希索引、分块拼接与块级 GC/打包压缩，显著增加复杂度与小文件随机读开销；且 casync 把 GC 根交给调用方参数列举极易误删活块。
6. **IPFS / 内容网络检索 / Erasure Coding / 多节点副本**：否决。单实例嵌入式运行时为非目标，引入网络身份、DHT 与加密寻址超出边界且增加攻击面。
7. **Koishi `analyze(url)`/`transform(content)` 内置下载与永久公网 URL**：否决。URL 抓取把 SSRF 与下载安全拖入存储底座，公网永久链接绕过作用域权限；本库只存字节并返回受权限约束的 `FileRef`。
8. **filestore 内置 FTS/向量索引或外接 Typesense**：否决。Immich 官方在 v1.91.0 因双写同步 1000+ 行维护负担与索引加载/内存问题移除 Typesense；`dsh-roost` 实测 SQLite FTS5 `unicode61` 不切中文；`list.meta` 传入即 `002` 拒绝，避免假装支持过滤而返回未过滤全集。
9. **把 sha256 同时作 `asset.id` 或把 `file_reference` 当内容哈希**：否决（同 1）；平台逻辑 ID 与密码学内容哈希严格分离。
10. **Scoped 句柄默认开放 `quarantine`/`sweep`**：否决。`quarantine` 会拉黑全局 sha256，`sweep` 会物理删文件；最小权限下默认关闭、显式授权开启（fail-closed）。

## 开放问题（留待后续 ADR / 演进任务）

1. **静态加密下的内容寻址口径**：明文 SHA-256 作为地址与黑名单键会暴露相同内容相关性（跨用户确认攻击/相同文件关联），而随机 nonce 加密又会破坏物理去重（收敛 nonce 与确定性加密各有明文等价泄露风险）；密钥保管如何对接系统钥匙串（规划 §2.27）也需专项 ADR。
2. **多后端并存与跨后端搬迁**：本任务单 `backend` 注入，blob 位置完全由 `sha256` 派生；若未来像 MMR `forKinds` 那样按 kind 把缩略图/远端缓存/原件放到不同后端，或迁移 datastore，需要在 `file` 表扩展 `backend` 列（schema v2）并定义迁移/回退一致性。
3. **`retentionPolicy` 回调的沙箱与纯函数约束**：任意 JS 函数回调可能阻塞 `sweep`、产生副作用或依赖外部状态破坏 `dryRun` 一致性；后续开放时优先设计声明式保留规则（字段比较 DSL）而非任意函数，或限定 worker + 超时执行。
4. **元数据过滤与搜索消费边界**：`list.meta` 若未来开放，仅开放精确键值等值有界查询还是交由 `messages@1`/专用搜索模块维护倒排索引，需评估 SQLite JSON 索引、中文分词与用户数据删除联动（向量索引也须随 `quarantine`/删除清理）。
5. **`onFileEvent` 到 kernel 事件总线的迁移**：公开契约需保持 Promise 化；迁移到内核事件时事件名拟为 `file.created`/`file.deleted`/`file.quarantined`/`file.swept`（遵循 `<domain>.<past-tense-verb>`），需定义异步派发顺序、背压与跨 worker 订阅取消语义。
6. **`sweep` 的周期调度与配额默认收紧**：当前底座零定时器，周期触发者（runtime scheduler 还是显式维护命令）与生产默认 `maxBytes` 值需结合实例存储预算确定。
7. **版本历史模型**：`versionOf` 解除 002 拒绝后，版本链是存 `asset` 新列还是独立 `version_group` 表、旧版本是否共享 `usage` 钉住语义，需专项 ADR。

## 影响

- SDK 增量新增 `files.ts` 并在 `index.ts` 导出（`CONTRACTS.filesStore` 加入常量表），不改动既有 `Message`/`HostApi`/`HostFs` 契约，向后兼容。
- `host-node` 在 `index.ts` 增加 `createNodeFileBackend` 与宿主包装能力，供 Node 外壳与运行时装配默认 `file` 后端；其他包无须改动即可在后续任务中消费 `files.store@1`。
- `storage` 模块 kind 下新增标准实现；与 Depot 全局包存储（规划 §2.7 `~/.roost/store/<name>@<version>/<sha256>/`）完全隔离、互不清扫。
