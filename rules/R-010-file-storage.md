<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-010 文件存储与内容寻址资产边界

## 编号

R-010

## 来源

文件管理底座安全设计审计与威胁模型（架构决策 `ADR-0006`，[0006-filestore.md](../docs/adr/0006-filestore.md)）；延续复盘 `PM-0001`、`PM-0002` 形成的 `R-006`–`R-009` 边界治理要求与 [boundaries](../docs/conventions/boundaries.md) 安全默认约定。

## 规则描述

1. **L1 与宿主边界**：`@roost/filestore` 源码不得导入任何 `node:*` 模块或第三方运行时依赖，不得使用 Node `Buffer` 处理二进制；SQL 只经 `host@1` 的 `host.sql` 访问本模块专用数据库，物理字节只经注入的 `FileStoreBackend` 读写。`put` 只接收 `bytes` 或 `stream`，禁止接收 URL 由存储层自行下载；禁止直接读写 `storage-sqlite` 或 Depot 包存储目录。
2. **blob 只写一次、原子落位、读时哈希校验**：物理 blob 文件名与路径只由 64 位小写十六进制 SHA-256 推导（`filestore/blobs/<aa>/<bb>/<sha256>`，头 10B 为 `magic "ROFS" + version(u8) + codec(u8) + flags(u32 BE)`，负载哈希不含头）。写入必须先写同文件系统唯一随机临时文件、fsync 并核对 sha256/预期哈希后再原子无覆盖提交（硬链接 `link` 或 `COPYFILE_EXCL`），**严禁覆盖已有 blob**、严禁固定 `.tmp` 名互写、严禁先删旧文件再写新文件。读取流在 EOF 重算负载 SHA-256 与尺寸；哈希/尺寸/头部校验失败必须隔离同哈希资产、写入持久 sha256 黑名单、立即在进程内阻断该哈希并抛 `ROOST-E-FILES-004`，不得崩溃进程或把坏数据当正常结果返回。
3. **路径与符号链接防护**：`FileRef`（`fil_<32 hex>`）、sha256、kind、scopeId、filename 等字符串绝不可未经白名单校验直接拼接文件系统路径；后端 key 必须为严格 `/^[0-9a-f]{64}$/`，`list` 前缀只允许空串或 1–4 位 hex。后端访问每个路径段必须 `lstat` 检查并拒绝符号链接/junction（`isSymbolicLink()`），打开文件尽量用 `O_NOFOLLOW` 并以 `fstat` 确认为普通文件；`filename` 仅是展示元数据，拒绝分隔符、`..`、盘符、控制字符且永不进路径。
4. **MIME 与不可信内容边界**：不信任扩展名或调用方自报 MIME。声明具体已知二进制 MIME 必须与魔数家族匹配（不符报 `ROOST-E-FILES-008`）；`text/*`/`application/json` 前缀不得含 NUL 或二进制签名；默认拒绝 HTML/SVG 活跃内容与声明 `text/html`、`image/svg+xml`（`allowActiveContent` 默认 `false`，开启时也不允许伪装为 `image/png` 等图片类型）。`meta` 必须为可 JSON 序列化的普通对象且不超过 `maxMetaBytes`，存储层不解释也不深合并进配置对象。
5. **kind 隔离与开放集合安全**：`kind` 为开放字符串集合，但名称必须匹配 `/^[a-z][a-z0-9-]{0,63}$/`；策略表必须用无原型对象或 `Object.hasOwn` 查找，严禁原型链污染。未知合法 kind 默认按 `temp` 策略或按显式配置 `002` 拒绝新 `put`，但存量数据仍可 `sweep`/读取清理；不硬编码穷举 `switch`。kind 配额 `{ ttlMs, maxBytes, maxFileBytes, maxEntries }` 逐 kind 独立配置，非负整数（`maxFileBytes` 为正整数）之外的值一律 `002` 拒绝。
6. **保留、引用计数与清理安全**：保留判定挂在 `usage` 上——**凡 `usageCount > 0` 的资产，TTL 与配额清理一律不得删除**；无 `usage` 的 `asset` 才按 kind TTL（自 `asset.created_at` 起算）与配额由 `sweep` 淘汰；`file` 仅在无任何 `asset` 引用时删除（SQL 事务内 `NOT EXISTS` 复核 + 外键 `ON DELETE RESTRICT`）。`sweep` 必须先提交删除 DB 引用的事务再删后端 blob，并支持无副作用的精确 `dryRun`；清理孤儿 blob 必须有宽限期（`orphanMinAgeMs`）防并发 `put` 竞态。`put` 超配额返回 `006` 拒绝并补偿清理本次未引用的新 blob，不得在 `put` 内隐式淘汰他人文件；配额永不阻止 `sweep`/`release` 等释放操作。`sweep`/`put` 互斥串行且不跨 `await` 持有 SQLite 事务。
7. **隔离与防重放（quarantine）**：`quarantine` 必须把资产标记隔离并写入 `filestore_blocklist` 的 `sha256` 黑名单；黑名单独立于 `file`/`asset` 表存在，资产被清理后黑名单仍须阻止同哈希 `put`/`import` 重放（`005`）。被隔离或命中黑名单的资产不可 `get` 不可 `retain`（005）；不向普通模块提供 `unquarantine` 接口。读时损坏触发的自动隔离与黑名单具备持久化与进程内双保险。
8. **权限与跨作用域隔离**：`retain`/`release` 只能操作当前句柄 `owner` 名下且 `refKind` 在句柄允许范围内的 `usage` 行（`usage` 主键含 `owner`），任何模块不得 `release` 其他模块的引用。受限句柄 `get`/`stat`/`list` 只能访问授权 `kind` 或本 `owner` 自有资产；受限句柄绑定的 `scopeId` 不得在 `put` 时被改写成其他 scope（越权 `007`）。受限句柄默认禁止 `quarantine` 与 `sweep`，须由装配配置显式授权（`allowQuarantine`/`allowSweep`），且受限 `sweep` 只能清理本 `owner` 的无引用资产。受限句柄的事件订阅只投递其可见资产的事件，不得跨作用域泄漏 `FileRef`。
9. **未支持配置与演进预留字段显式拒绝（`002`）**：下列字段在实现前必须显式拒绝，禁止静默忽略或假支持：`codec` 非 `"raw"`；`encrypt` 为 `true` 或非布尔值（`undefined`/`false` 允许）；`versionOf` 非 `undefined`；kind 策略 `retentionPolicy` 非 `undefined`；`list.meta` 非 `undefined`（防止调用方以为已过滤而收到全量结果）；`backendKind` 非 `"file"` 且未提供自定义 `backend` 实例；未知顶层配置键或未知 kind 策略键。
10. **脱敏、取消、有界流与原子生命周期**：错误与事件不得包含原始文件名/路径/URL（含签名 query）、`refId`、`meta` 内容、文件字节或底层 OS/SQL 原始错误消息；对外错误不挂含敏感路径的原始 `cause`。流处理每块检查 `AbortSignal`（外部取消抛 `009`），`reader.cancel()` 与清理设短超时（≤200 ms 竞速且 `finally` 清定时器）或不阻塞尽力执行。`dispose()` 幂等、阻断新调用（`010`）、无残留 DB 句柄/timer/`.tmp` 文件；模块 `apply` 失败必须关闭已开 DB 并逆序回滚，不留服务与句柄（R-007）。

## 对应门禁 / 测试

- `pnpm check:gates`（`l1` 检查 `filestore` 零 `node:*` 导入与 `workspace:*` 依赖，`module-size` 检查包预算，`docs` 检查 ADR/规则/boundaries 配对与禁词）。
- `@roost/filestore` 与 `@roost/sdk` 负向测试覆盖：去重与 blob 唯一、读时损坏隔离拉黑与防重放、逐 kind TTL/配额与 `usage` 钉住、跨 `owner`/`refKind`/`scopeId`/`allowedKinds` 权限拒绝、路径穿越/绝对路径/symlink/junction 拒绝、MIME 魔数与 HTML/SVG 伪装拒绝、并发 put/sweep 与多实例共享库、ENOSPC/只读/写失败注入清理 tmp、非法配置与保留字段 `002` 矩阵、`dispose` 无残留句柄与在途流取消、`export`/`import` 往返一致，以及关键分支的改坏实证。
- 代码评审按 `docs/conventions/boundaries.md` 文件管理章节逐条核对。

## 生效版本

0.1.0（随 `files.store@1` 契约冻结立即生效）。

## 状态

active

## 相关文档

`docs/adr/0006-filestore.md`、`packages/sdk/src/files.ts`、`packages/filestore/README.md`、`docs/conventions/boundaries.md`、`docs/plan/product-plan-v1.6.md`。
