---
id: ROOST-PLAN-001
title: Roost 产品线规划
lang: zh-CN
type: plan
status: active
updated: 2026-12-31
tags: [roost, plan, architecture, governance]
summary: Roost 新线内核、模块体系、市场、质量与治理的正式规划（中文主文，v1.6 将定位升级为模块化、多平台、多模态智能体运行时，并补充输入/输出扩展面与演进预留原则）。
related: [ROOST-PLAN-001-EN]
---

# Roost 产品线规划

| 文档信息 | 内容 |
|---|---|
| 文档编号 | ROOST-PLAN-001 |
| 版本 | v1.6（定位升级为模块化、多平台、多模态智能体运行时；补充输入/输出扩展面与演进预留原则） |
| 发布日期 | 2026-12-31 |
| 适用范围 | Roost 新线内核、模块体系、市场与发行 |
| 文档语言 | 中文主文（英文版 [product-plan-v1.6.en.md](./product-plan-v1.6.en.md) 为摘要与关键表对照，差异以中文主文为准） |
| 文档性质 | 独立主文（`type: plan`），与英文摘要（`type: plan-summary`）均不适用普通文档 400 行上限；索引按 `(id, lang)` 唯一 |
| 维护 | Roost 核心维护组 |

## 1. 概述

### 1.1 产品定位

Roost 是一个模块化、多平台、多模态的**智能体运行时（Agent Runtime）**产品线。其核心是一个不依赖界面、不绑定外壳的运行时内核（`@roost/kernel`，位于单仓 `roost-qq/roost`），全部能力——外壳、界面、平台适配、AI 接入、智能体运行时、输入/输出编解码与能力协商、功能与存储——均以可装卸模块提供。它面向的不只是聊天机器人：输入侧为语音/图像/文件/传感器/事件等通路保留平台中立的扩展面，输出侧为文本/语音/图像/动作/设备/Webhook 等输出端保留结构化输出意图与能力协商；0.1 以聊天闭环纵向验证整条内核链路，后续方向按扩展面逐步接入。任意发行形态都是"同一内核 + 一组模块"的组合结果：纯命令行版、WebUI 版、Windows / macOS / Linux 独立软件、DSH 插件、移动端应用、服务端容器，均通过组合包（Flavor）清单声明，而非独立代码线。

产品名定为 **Roost**。仓库统一使用 `roost-*` 前缀。

### 1.2 设计目标

规划以十条硬性要求作为验收基线，每条要求对应明确的实现机制与验收方式。

| 要求 | 含义 | 实现机制 | 验收方式 |
|---|---|---|---|
| 高度自定义 | 用户可替换任意一层并自由组合 | 一切皆模块；同一能力多实现并存、可切换；服务依赖注入（`provides` / `requires`）；配置即组合；适配器能力协商；功能包（pack）组合能力（§2.29）；前后端分离、主题令牌自定义、界面扩展三档（§2.22） | 同一内核在 CLI、WebUI、桌面、DSH、移动端五种形态运行；更换 AI 提供方、适配器、界面、记忆或语音实现无需修改代码；一个功能可由多个单一职责模块组合实现，功能包只引用已发布模块；可换主题包与整套前端 |
| 可维护性好 | 改动影响可控，故障模块不拖累全局 | 可逆副作用（`ctx.effect` 与 LIFO 回滚）；依赖驱动生命周期；模块三级规模预算（单文件 / 单函数 / 单模块，§2.29）；配置 schema 化；TypeScript 直接运行；分层依赖；CodeScene 代码健康与 Codecov 覆盖率门禁（§2.21）；分层测试体系与场景目录（§2.23） | 单文件 ≤ 300 行（内核核心 ≤ 400，硬顶 800）、单函数 ≤ 50 行、单模块 src 总行数 ≤ 预算（§2.29）门禁；热重载后无残留监听、定时器与连接；新增依赖须有架构决策记录；改动集代码健康不下降、覆盖率达标；每项功能附场景测试与交互测试，模块组合冲突可见 |
| 生态开放 | 外部开发者可低门槛开发、发布与获利 | 开放 SDK、脚手架与测试套件；模块许可自选（含专有模块上架）；三档隔离；细粒度权限与安装授权；签名市场；组合包可导出分享；市场与 MCP 管理均为模块（§2.28） | 外部开发者仅凭文档即可完成模块开发与上架；未签名模块可在开发者模式加载；权限撤销立即生效；MCP 客户端可经 `mcp-server` 直接管理配置且受策略约束 |
| 兼容性强 | 多平台、多版本、新旧平滑过渡 | 统一消息模型与能力协商；三层契约版本（`kernelApi` / `service@major` / 能力级）；兼容矩阵；两 minor 废弃预警；数据 schema 迁移 | 同一功能模块在 QQ、Telegram、Satori 等适配器下按能力正确降级；旧线数据可导入；内核升级不破坏既有模块 |
| 优化好 | 快、省、稳且不回退 | 性能预算纳入 CI 基准测试；模块懒加载；流式直通；连接复用；SQLite WAL；缓存与背压；重负载下放 worker / 独立进程；内置指标 | 预算表（§2.10）每项均有基准测试；普通 PR 看趋势告警，候选发布对固定基准复测阻断 |
| AI 友好 | 任何 AI 阅读仓库即可定位、修改并验证 | 根目录与每包 `AGENTS.md`；`llms.txt`；JSON Schema 全量发布；类型即文档；统一错误码与修复提示；`--json` 内省命令；固定模块目录布局；脚手架自带契约测试；文档带 front-matter 与机器可读索引 `docs/index.json` | 未接触仓库的 AI 仅凭 `AGENTS.md` 与模块文档即可完成适配器新增、功能修改与测试修复 |
| 中英双语 | 文档、界面、错误信息、术语全双语 | 文档配对文件；站点 `/zh` 与 `/en`；术语表统一译法；内核 `ctx.i18n` 与模块语言包；界面、CLI、错误、市场卡片双语 | 文档与语言键双门禁全绿；切换语言后无残留 |
| 开发者友好 | 新开发者半天内可提交首个合并请求 | 双语贡献指南与四篇开发教程；`roost dev` 沙箱与模拟平台适配器；`roost new` / `roost test` / `roost publish` 一条命令；CI 分阶段反馈；维护者 48 小时首响（PR 一般响应；安全报告按 §6.3 时限）；翻译贡献通道 | 新开发者按贡献指南 30 分钟内跑通 `roost dev`；外部请求 48 小时内获得首次响应 |
| 自动化 | 能生成的绝不手改，源头唯一 | 源头仅为源码、清单、变更集与术语表；Action 与脚本生成文档、Schema、市场索引、校验和、变更日志、安装包与站点；`check:gen` 重跑比对无差异 | 合并请求中不出现手工同步改动；`check:gen` 全绿；一次合并完成发版全链路 |
| 可扩展 / 留冗余 | 当前不实现的能力，先预留接口与字段；面向多平台、多模态与多输出端演进 | 契约版本化；清单保留未知字段与 `x-*` 扩展位；枚举保留扩展值；隔离档可原地升级；消息段可扩展；**平台中立的输入/输出扩展面（多模态 Input Envelope、Output Intent/Output Sink 与能力协商）；** 多源 feed；迁移框架；特性开关；灰度配置；插件点；提示词与配置可见可调 | 新增隔离档、发布通道、质量等级、平台、输入模态或输出端时无需改动既有模块清单或核心；旧配置与新字段共存；不支持的输入/输出能力显式降级/拒绝 |

### 1.3 范围

- **首期（0.x）**：桌面三端（Windows / macOS / Linux）、纯 CLI 版、WebUI 版、DSH 插件形态、核心模块迁移、市场与依赖中枢、双语文档体系；输入/输出扩展面契约（多模态输入与多输出端预留）。
- **后续**：Android 独立版、iOS 伴侣端、自定义组合构建服务、WASM 隔离档、云同步、商业化模块；语音/图像/传感器/设备与自动化输出等按扩展面接入。

### 1.4 术语表

| 中文 | English | 说明 |
|---|---|---|
| 内核 | kernel | `@roost/kernel`，无界面、不绑定外壳的运行时 |
| 外壳 | shell | 进程入口与宿主接口实现，如 `host-node`、`host-desktop` |
| 模块 | module | 可装卸单元，清单声明类型、权限、依赖与平台 |
| 适配器 | adapter | 平台消息收发模块，如 `adapter-qq-official` |
| 智能体运行时 | agent runtime | 模型驱动、带上下文/工具/会话的运行时主体（对话为一类场景，不限于聊天） |
| 机器人 | bot | 平台侧账户/机器人实例（如 QQ 机器人），不等同于项目整体定位 |
| 多模态 | multimodal | 支持文本/语音/图像/文件/传感器/事件等多种输入与输出形态 |
| 模态 | modality | 输入/输出的内容形态（text/audio/image/file/sensor/event 等） |
| 输入信封 | Input Envelope | 平台中立的标准化输入事件（来源、模态、内容、附件、信任级别）；为后续输入/输出抽象规划的预留契约 |
| 输出意图 / 输出端 | Output Intent / Output Sink | 结构化输出请求与其投递实现（文本/语音/图像/动作/设备/Webhook 等） |
| 演进预留 | evolution headroom | 为后续平台/模态/输出端新增预留契约、能力协商与降级点，不预先堆实现 |
| 组合包 | flavor | 内核与模块的预设组合清单 |
| 依赖中枢 | Depot | 统一的依赖声明、解析、获取与挂载系统 |
| 能力协商 | capability negotiation | 适配器声明能力，功能模块按能力降级 |
| 可逆副作用 | reversible effect | 模块注册的一切资源在卸载时按后进先出顺序回滚 |
| 隔离档 | isolation tier | in-process / worker / process 三档运行隔离 |
| 契约 | contract | 版本化的服务接口定义 |
| 发布通道 | release channel | snapshot / stable / lts；模块通道 edge / stable |

## 2. 总体架构

### 2.1 分层结构

```
形态（组合结果）  纯 CLI 版 · WebUI 版 · 桌面软件 · DSH 插件 · 移动端 · 服务端
外壳 shell        host-node · host-desktop · host-dsh · host-android · host-ios
界面模块 ui        ui-cli · ui-web · ui-desktop · ui-mobile · ui-dsh
业务模块          adapter · ai-provider · agent · feature · storage · panel · tool
内核 @roost/kernel  headless、无界面、不绑定外壳
宿主接口 Host API 由外壳注入：网络 · 文件 · 加密 · 定时 · SQLite · 通知；spawn 仅桌面
```

内核不感知自身运行于何种外壳；外壳决定进程形态与宿主接口实现；界面为普通模块，可缺省（纯 CLI），可多个并存（WebUI + 桌面窗口 + 托盘）。

### 2.2 内核职责

- **模块容器**：`apply(ctx, config)` 生命周期；`provides` / `requires` 服务注入；可逆副作用，卸载按后进先出回滚；Fiber 状态机 `PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED`；配置热更新按「预检 → 切换路由 → 旧回合收尾 → 释放资源」执行，进程不重启；预检失败保留旧实例；撤权优先于旧回合继续执行；涉及端口或独占连接时须定义切换失败后的恢复条件。
- **统一消息模型**：`Message{ segments[] }`，段类型包括 text、mention、image、audio、video、file、sticker、reply、forward、markdown、keyboard，并支持自定义扩展段；适配器声明 `capabilities{ markdown, buttons, recall, edit, mediaUpload, maxTextLen, rateLimit }`。
- **会话与路由**：`platform + botAccount + channel/group/user`；权限（所有者、管理员、群级开关）；配置 schema 生成读写与校验，未知字段保留；审计账本。
- **消息管线**：入站过滤 → 触发判定 → 智能体 → 出站过滤、分片与降级；各阶段可被模块挂载；事件派发语义明确（emit / serial / parallel / waterfall）。
- **基础服务**：调度、日志、国际化、存储抽象（KV / 文件 / SQL / 向量，四层职责见下）、HTTP 客户端、密钥保管（优先系统钥匙串：Windows DPAPI、macOS Keychain、Linux Secret Service、Android Keystore、iOS Keychain；不可用时降级为加密文件）、更新器、HTTP 服务宿主、指标。
  - **KV 层**：`storage.kv@1`（`@roost/storage-sqlite` 参考实现），按命名空间存 UTF-8 字符串键值，不承载大二进制。
  - **文件层（细化，`files.store@1`）**：默认参考实现为 `@roost/filestore`（`kind: storage`，契约 `FilesStoreService`、`FileRef`、`PutOptions`、`StoreStats` 与 `FileStoreBackend` 定义在 `@roost/sdk`），架构与安全契约见 [ADR-0006](../adr/0006-filestore.md)（[英文](../adr/0006-filestore.en.md)）与 [R-010](../../rules/R-010-file-storage.md)（[英文](../../rules/R-010-file-storage.en.md)），边界细则见 [boundaries](../conventions/boundaries.md) 第 9 节：
    - 布局与格式：内容按未压缩逻辑负载的 SHA-256 寻址，物理 blob 存于 `<dataDir>/filestore/blobs/<前2>/<次2>/<sha256>`（10 字节 `magic "ROFS" + version + codec + flags` 头 + 负载，写一次且原子无覆盖提交、读时流式哈希校验）；索引独立存 `<dataDir>/filestore/files.sqlite`（`filestore_file` / `filestore_asset` / `filestore_usage` 三表，外加 `filestore_blocklist` 防重放黑名单表），不使用 SQLite BLOB 存二进制。
    - 双层标识与引用：`FileRef` 为不透明逻辑资产 ID（逻辑 `asset` 持有 `kind`、`filename`、`contentType`、来源与 `meta` JSON），同内容多资产共享 `file`/blob；保留挂在 `usage` 上（模块只能 retain/release 自身 `owner`/`refKind` 的引用），有 `usage` 的资产不被淘汰，无 `usage` 的 `asset` 按开放 kind 集合（`KNOWN_KINDS` 常量 + `temp` 回退）各自 `{ ttlMs, maxBytes, maxFileBytes, maxEntries }` 由 `sweep` 清理，`file` 无 `asset` 引用时可删；提供 `usage` 钉住的引用计数 GC 与只读准确的 `dryRun`。
    - 安全与隔离：`quarantine` 标记不可读并写 `sha256` 黑名单防重放（读时损坏自动隔离拉黑）；拒绝路径穿越/符号链接逃逸/MIME 伪装与默认 HTML-SVG 活跃内容；per-instance `dataDir` 加 `scope_id`/`owner`/`kind` 隔离与受限句柄权限矩阵。`put` 只收 `bytes`/`stream`（流式 I/O，不在存储层抓 URL，不 own SSRF 下载、缩略图/转码、OCR 或向量搜索）。
    - 后端与演进边界：物理字节经 `FileStoreBackend`（`put/get/delete/stat/list`）抽象，默认 `file` 后端由宿主提供（Node 端 `host-node`），`s3` 等后端后续实现同一接口接入；`codec:"zstd"`、`encrypt:true`、`versionOf`、`retentionPolicy` 回调与 `list.meta` 过滤当前仅契约预留并显式 `002` 拒绝；`onFileEvent` 当前为本地同步回调列表（后续可接内核事件总线）。InputEnvelope / OutputIntent 等多模态 I/O 扩展面的附件与媒体引用统一携带 `FileRef`，不内嵌大二进制；模块级 I/O 抽象契约与演进路径见 [ADR-0007](../adr/0007-io-abstraction.md)（[英文](../adr/0007-io-abstraction.en.md)）。
    - 与 Depot CAS 及其他层的关系：Depot 全局包存储 `~/.roost/store/<name>@<version>/<sha256>/`（§2.7）面向可重建依赖发行物、多实例共享；`files.store@1` 面向运行时用户与模块文件、按实例隔离与保留策略管理，二者目录、用途、生命周期完全分开互不清扫。SQL 层承载结构化关系数据与元数据（`storage-sqlite`/`host.sql`），向量层由 `memory`/后续搜索模块自行管理嵌入与向量索引并消费 `filestore` 的 `stat`/`list`/`get`，filestore 不 own 搜索。
- **模块市场**：索引签名、语义化版本解析、锁文件、依赖自动安装、SHA256 校验。

### 2.3 分层依赖策略

| 层 | 约束 | 包含 |
|---|---|---|
| L1 内核与基础模块 | 零 npm 依赖，仅需 Node ≥ 24（LTS） | `@roost/kernel`、`host-node`、`host-dsh`、`ui-cli`、`ui-web`、`adapter-qq-official`、`ai-provider-openai-compatible`、`agent-core`、`agent-command`、`storage-sqlite`、`depot`。仅使用 Node 内置与 Web 标准：`fetch`、`WebSocket`、`FormData`、`Blob`；`node:*` 直接导入按 L1 白名单约束（见本节与 ADR-0001），其余内置模块为后续阶段目标 |
| L2 扩展模块 | 可声明依赖，由安装器装入数据目录 | npm 包、原生预编译包、外部二进制（ffmpeg、Applio、虚拟环境）、资产（模型、音色、字体） |
| L3 外壳 | 自带运行时，用户无需安装 | `host-desktop` 自带运行时；`host-android` / `host-ios` 内嵌 JS 引擎；`host-node` 安装包可自带便携运行时 |

- L1 包 `dependencies` 必须为空（或仅工作区引用）；`node:*` 直接导入按 L1 白名单约束（与 `scripts/check-l1.mjs` 的 `NODE_ALLOWLIST` 一致）：`host-node` 与 `cli` 允许全部 `node:*`，`depot` 仅 `node:crypto`，`ui-cli` 仅 `node:fs` / `node:path`，`ui-web` 仅 `node:http` / `node:fs` / `node:path` / `node:url` / `node:os`；其余包（含 `kernel`、`sdk`、adapters、`test-kit`）不直接导入 `node:*`，一律经 `ctx.host.*`（Host API）访问；`host-android` / `host-ios` 以原生桥实现同一 Host API；`storage-sqlite` 在 `host-node` 使用 `node:sqlite`，移动端由宿主桥接原生 SQLite。规划中列举的 `node:net`、`node:tls`、`node:zlib`、`node:worker_threads`、`node:test` 等属后续阶段目标，加入白名单前禁止导入。
- 版本门槛为 Node ≥ 24（LTS）硬门槛；低于 24 的版本不支持（旧线「降级 JSON 存储」为历史行为，新线不提供），统一以发布产物与 Node 24 LTS 验收。`node:sqlite` 在 Node 24.15 进入候选发布阶段，`storage-sqlite` 保留 `better-sqlite3` 作为 L2 可选后端以规避 API 变动风险。
- **TypeScript 发布规则**：Node 24 默认设置下，仅含可擦除类型的 `.ts` 在普通目录可直接运行，但经 `node_modules` 包入口加载会报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`。因此 TypeScript 为唯一源码真相，**`tsc` 生成 `dist/` 发布产物**；测试经类型剥离加载器直接运行 TS 源并按 TS 源统计覆盖率，`dist/` 用于发布、CLI 冒烟与测试审计；源码不另存 JS 副本，不引入第二真相来源。低于 24 的版本不支持，统一以发布产物与 Node 24 LTS 验收。
- **前端依赖边界**："L1 零依赖"仅指后端运行时零外部依赖；`ui-web` 等前端构建依赖随包发布静态资源并照常审计所含依赖；禁止第三方导入的范围限于 L1 后端包与内核，不含前端构建期。
- 语音编解码（`silk-wasm`）不进入 L1，由 Depot 按可选依赖安装，缺失时降级为不收发语音。

### 2.4 模块类型

| kind | 职责 | 示例 |
|---|---|---|
| `shell` | 进程入口、宿主接口实现、运行时打包、安装与更新、权限弹窗；每个组合包指定一个，位于引导位 | `host-node`、`host-desktop`、`host-dsh`、`host-android`、`host-ios` |
| `ui` | 用户界面，可零个、一个或多个 | `ui-cli`、`ui-web`、`ui-desktop`、`ui-mobile`、`ui-dsh` |
| `adapter` | 平台消息收发 | `adapter-qq-official`（第一方）、`adapter-onebot`、`adapter-telegram`、`adapter-satori` 等 |
| `ai-provider` | 模型接入 | openai-compatible、deepseek、anthropic、gemini、ollama、router |
| `agent` | 对话编排 | `agent-core`（共享工具循环与 MCP 客户端库，L1）、`agent-command`（AstrBot 式，L1 可实现）、`agent-companion`（aurabot 式，L2 组合）、`agent-dsh`（DeepSeek Harness 桥接） |
| `feature` | 能力模块 | persona、memory、mood、proactive、voice、song-cover、gallery、stickers、imagegen、search、group-admin、bilibili、subscriptions、`market`（市场模块，§2.28） |
| `storage` | 存储实现 | sqlite、json、vector、cloud-sync |
| `panel` | 面板页面与组件 | 概览、模块管理、日志、人格编辑 |
| `tool` | 工具包与 MCP 桥接 | 联网搜索、浏览器、代码执行、`mcp-server`（对外 MCP 管理服务，§2.28） |

**模块元数据**：清单增加 `budget`（`maxSrcLines` / `maxFiles` / `maxExports`，模块规模预算，§2.29）、`quality`（质量等级，§6.3）、`configFlow`（是否支持面板配置）、`connectivity`（`local` / `cloud` / `hybrid`）；市场卡片、隐私说明与 `roost audit` 均读取这些字段。

**模块粒度**：一个模块只承担一个职责；功能过大时按「能力分解」拆为多个协作模块（§2.29），不以单文件 800 行为唯一约束。

### 2.5 平台分级

- 模块清单声明 `platforms: ["node","android","ios","dsh"]` 与 `permissions: ["net","fs:data","spawn","native","notify"]`。
- 市场与安装器按宿主能力过滤；依赖 `spawn` 的模块（ffmpeg、Applio、本地 TTS、本地模型）标记为仅桌面；移动端仅安装纯 JS 与网络类模块，或使用云端替代实现。
- 内核与基础模块禁止依赖 Node 内置之外的任何实现；其余外壳通过宿主接口桥接。
- **移动端依赖区分**：模块清单将依赖区分为 `bundled`（已打包）、`optional`（可选）、`downloadable`（需下载）、`host-provided`（宿主提供）；移动端只允许 `bundled` 与 `host-provided` 依赖；**iOS 伴侣端单列能力承诺，不与 Android 独立版共用本地机器人能力承诺**。

### 2.6 外壳与开箱即用

| 外壳 | 形态 | 运行时来源 | 用户额外依赖 |
|---|---|---|---|
| `host-node` | 纯 CLI / 守护进程 / Docker | 仅需 Node ≥ 24，或安装包自带便携运行时 | 无 |
| `host-dsh` | DSH 插件 | DSH 自带运行时 | 无（插件包依赖为空） |
| `host-desktop` | Windows / macOS / Linux 独立软件 | 自带运行时（首选 Tauri 2，Linux WebView 差异需持续集成验证） | 无 |
| `host-android` | Android 应用 | 内嵌 JS 引擎（QuickJS-ng / Hermes 候选，以验证结果定） | 无 |
| `host-ios` | iOS 伴侣应用 | JavaScriptCore / QuickJS（无 JIT） | 无 |

桌面与移动端安装包内置运行时、默认组合包模块与预置依赖，用户仅需完成三步：填写平台凭据（或扫码）、填写模型密钥、开始对话。`host-node` 与 `host-dsh` 仅依赖宿主运行时，不下载第三方包。

### 2.7 依赖中枢 Depot

**现状问题**：依赖实现分散——框架与宿主各有一份镜像逻辑，插件各自安装 `node_modules`，功能包装入数据目录，安装器描述符、`dependencies` 与市场清单三套规则并行。新线统一为 Depot。

**运行期四段式**

| 阶段 | 规则 |
|---|---|
| 声明 | 模块清单 `deps` 字段，四类统一：`npm{name,range}`、`native{pkg,platforms}`、`binary{urls,sha256,install}`、`asset{files,sha256}`，支持 `optional`、`platforms`、`provides`。旧安装器描述符并入 `binary.install`，不再另设 `dependencies` 字段 |
| 解析 | 每个实例一份 `roost.lock`；**版本选择按各消费方的约束求解**：约束有交集则选满足交集的最高版本，无交集时允许并存或明确报冲突（不得按"同一主版本只存一份"简单合并）；锁文件记录消费方与精确版本；按平台与架构仅解析当前产物；首期可先支持预解析锁文件与已验证产物 |
| 获取 | 官方 Depot 索引（签名）→ 官方 CDN → npm registry → 系统已安装 → 离线包；各来源产出统一 `Artifact`，校验失败自动切换；并行下载与断点续传；不执行安装脚本，需运行外部命令的 `binary.install` 须声明 `spawn` 权限并经用户确认 |
| 挂载 | 全局内容寻址存储 `~/.roost/store/<name>@<version>/<sha256>/`，多实例多模块共享去重；实例按锁文件映射挂载（Windows junction / hardlink；移动端使用应用私有目录）；模块不直接解析 `node_modules`，由内核加载器注入（ESM 裸模块名经 Node 模块定制钩子 `module.register` 按锁文件映射到存储，无钩子环境降级为实例目录符号链接树）；引用归零后可 `roost deps gc` 回收 |

**命令**：`roost deps status | install | verify | repair | prune | gc | export | import | why | autoremove | cleanup`，以及 `roost module pin`。模块装卸自动增删引用；锁文件差异可审计（引入方、版本、来源、SHA256）。区分「显式安装」（`roost module add` / `roost pack add`）与「依赖引入」：显式安装项不被自动清理；`roost deps why <name>` 反查引用链；`roost deps autoremove` 清理引用归零的孤儿依赖（默认 dry-run，`--force` 执行）；`roost module pin` 锁定版本并禁止自动清理与自动更新；`roost deps cleanup` 回收旧版本与缓存（默认保留 30 天，可配置）；清理操作写审计日志。

**复用原则**：镜像逻辑、打包脚本合并为内核 `depot` 包（零依赖）与 `roost-depot` 命令行工具；**只有内容一致的文件可共享存储**；每个消费方按锁文件取得精确版本，已有有效锁文件时按锁文件安装，显式更新时再选新版本；通用依赖由提供方模块声明 `provides` 共享；外壳安装包内的预置依赖首次启动直接映射进存储；开发侧使用工作区与依赖目录统一版本、单一构建配置、变更集管理版本。

**移动端**：禁止运行时 npm 安装；依赖分别声明类型（`bundled` / `optional` / `downloadable` / `host-provided`）、交付方式与是否必需；仅在按平台过滤并匹配随包及宿主依赖后，仍有**必需**依赖未满足时拒载；缺失**可选**依赖只禁用对应能力。

### 2.8 隔离与权限分级

| 隔离档 | 机制 | 适用 | 权衡 |
|---|---|---|---|
| in-process | 同 JS 上下文；内核仅暴露受控 `ctx.*`；`ctx.effect` 可逆 | 官方模块、外壳内置、L1 | 延迟最低；无硬安全边界，依赖审核与签名 |
| worker | `node:worker_threads` 独立线程与 RPC；崩溃隔离、超时终止、内存上限 | 受信任模块的崩溃与资源隔离（非安全边界） | 序列化开销；状态不共享；不降低安全要求 |
| process | 子进程与行 JSON over stdio；心跳健康检查、调用超时、资源配额；独立数据目录 | 声明 `spawn`、重依赖（ffmpeg、Applio、本地模型）或要求强隔离的模块 | 启动开销；流式需分帧 |

**权限模型**：权限在清单声明，安装时逐条授权并写入实例 `permissions.json`，面板可随时撤销；运行时由内核代理强制（模块无裸 `fetch` / `fs`）。权限项包括 `net:hosts[]`、`fs:data`、`storage`（表前缀）、`secrets:names[]`、`spawn:binaries[]`、`notify`、`schedule`、`clipboard`。敏感操作需确认并记入审计日志；**开发者模式若允许未签名代码，仅限独立开发实例使用，不用于正式实例**。移动端宿主桥不提供 `spawn` 与任意路径访问。

**信任与隔离政策（0.x）**：

- **0.x 正式实例仅运行受信任代码**：官方模块、外壳内置或经审核并签名的模块；未签名或不受信任的第三方代码不加载。
- **信任来源不自动授权运行**：来源可信只解决"可以加载"，模块仍须满足其清单声明的最低隔离级别；**宿主达不到该隔离级别即拒载，不降级运行**（移动端不支持 worker 时不退回 in-process 运行要求 worker 的模块）。
- **Worker 不是安全边界**：Node Worker 线程内仍可使用大部分 Node API；普通子进程也不等于系统级隔离；仅提供 `ctx` 代理无法证明文件与网络访问都经过授权。
- **开放不受信任插件的前置条件**（1.x 起）：受限身份、系统级隔离（容器 / 沙箱 / 虚拟机 / WASM 等）、按权限代理调用；移动端无合适隔离时只保留安全可用功能。
- **界面脚本**：插件界面优先声明式；动态导入的脚本仅限完全信任来源（官方或审核通过），用签名核对来源并另行授予执行权限。
- **撤销语义**：撤销授权后拒绝后续请求，并明确在途任务的终止或失效方式；撤权优先于旧回合继续执行。
- **异步契约**：所有跨模块服务接口方法必须返回 Promise（异步签名），以支持 worker / process 档的代理转发；同步方法仅限 in-process 内部实现，不得出现在 `@roost/sdk` 公开契约中。

### 2.9 兼容性与契约演进

- 契约版本分三层：`engines.kernel`（模块声明所兼容的内核 API 语义化范围）、`service@major`（服务接口主号）、`adapter.capabilities`（能力级）；模块清单的 `api` 字段为清单 schema 版本，与产品版本、内核 API 版本三者独立；模块与内核不兼容时拒载并给出迁移指引。清单同时声明 `requires`、`platforms`。
- 兼容矩阵：内核 `N` 与最近三个次版本官方模块双向测试；市场展示适配内核版本、平台与依赖外壳。
- 适配器能力协商：功能模块只写一次，按能力降级（Markdown 转纯文本、按钮转文本指令、引用转文本、超长分片、限流排队）。
- 废弃策略：先发出两个次版本的废弃警告，再移除；破坏性变更须提供迁移工具或迁移文档。
- 数据兼容：配置与数据库带 schema 版本，打开时事务内迁移并备份；提供 `roost import --from qq-bot-roost | dsh-roost` 导入旧线数据。
- 可选兼容垫片：为旧插件协议提供运行时适配层，降低生态迁移成本，不承诺长期维护。
- API 守护：`roost api-check` 对比公开 API 报告，破坏性变更未标记主版本升级即阻断。

### 2.10 性能预算

| 指标 | 目标 |
|---|---|
| `host-node` + `lite` 模块冷启动 | ≤ 800ms |
| `host-desktop` 窗口可交互 | ≤ 1.5s |
| `lite` 常驻内存 | ≤ 120MB；每增一个官方模块 ≤ 10MB（清单声明预算） |
| `host-desktop` 整机（WebView + 内核 + 子进程）常驻内存 | ≤ 200MB；采样范围含 WebView、内核与子进程；Tauri 采用 Node 子进程时须明确打包、退出与恢复方式 |
| 消息链路开销（不含平台与模型耗时） | 入站到出站排队 P95 ≤ 15ms；端到端额外开销目标 ≤ 100ms |
| AI 流式首字节转发 | ≤ 50ms |
| WebUI 首屏 | ≤ 500ms |

**手段**：模块懒加载，依赖就绪才激活；消息段使用结构化对象减少深拷贝；AI 与适配器共享连接池，WebSocket 单连接加退避重连；SQLite WAL、预编译语句、批量事务与时间索引；消息 ID 去重 LRU 与能力缓存；会话队列、并发上限与令牌桶背压；重负载下放 worker 或独立进程；内置指标（延迟直方图、内存、模块耗时），支持 OTLP 导出（opt-in）；`roost doctor` 体检。

### 2.11 AI 友好

- **入口文件**：根目录 `AGENTS.md`（五分钟上手、目录地图、常用命令、修改路由表、硬约束）；每包 `AGENTS.md`；自动生成的 `docs/CODEMAP.md`；中英各一份 `llms.txt` 与 `llms-full.txt`。
- **契约机器可读**：`@roost/sdk/schemas/` 发布 JSON Schema（模块清单、配置、工具、事件、能力、错误）；`docs/api/` 由类型与注释生成；错误码统一 `ROOST-E-<域>-<号>`，附中英文案、修复提示与文档链接；CLI 支持 `--json`；内省命令 `roost inspect --json`、`roost explain <module>`、`roost doctor --json`。
- **代码约定**：一个模块一个目录，固定布局 `manifest.json` / `src/index.ts` / `README.md` / `README.en.md` / `test/` / `i18n/`；具名导出、无全局单例、无隐式副作用、配置仅从入参读取、禁止跨模块相对路径导入；文件 ≤ 800 行；生成文件头标 `@generated`；清单 `aiHints` 描述适用场景、配置示例、工具 Schema 与常见失败模式。
- **自证**：脚手架自带契约测试；`roost test` 一键运行类型检查、单元测试、契约测试、模拟 AI 对话回归与基准测试；破坏性变更提供迁移工具；改了清单或 Schema 未更新生成文档即阻断。

### 2.12 中英双语

- **文档**：中文 `foo.md` 与英文 `foo.en.md` 配对；站点 `/zh` 与 `/en`；`llms.txt` 双语各一份。`check-docs-i18n` 校验英文文件存在、标题层级与代码块数量一致、无空壳占位、链接有效。
- **术语**：`docs/GLOSSARY.md` 与 `GLOSSARY.en.md` 为唯一译法来源；机器翻译须通过术语检查。
- **产品**：内核 `ctx.i18n`；模块自带 `i18n/zh-CN.json` 与 `i18n/en-US.json`；清单标题、描述、配置标签使用语言键；界面、CLI、错误、安装向导、市场卡片、组合包名称与描述双语；系统提示词语言与界面语言解耦。`check-i18n-keys` 保证中英键对等；lint 禁止硬编码用户可见文本。
- **代码层**：标识符、包名、错误码、提交前缀、分支名使用英文；公共 API 注释中英双语。

### 2.13 开发者参与

- **快速上手**：`pnpm i && pnpm dev` 三端一致；`roost dev` 启动沙箱实例、热重载与 `adapter-sandbox` 模拟平台（无需真实凭据）；`pnpm test` 一键全量。
- **贡献文档**：双语 `CONTRIBUTING`（环境、分支模型、提交规范、评审标准、贡献者协议）；`CODE_OF_CONDUCT`；`GOVERNANCE`；`docs/dev/` 四篇教程（第一个模块、第一个适配器、第一个 AI 提供方、第一个界面页），各带可运行示例。
- **任务与社区**：问题模板（缺陷、功能、模块提案、翻译）；标签（`good first issue`、`help wanted`、`area:adapter`、`lang:en`、`lang:zh`）；模块提案须附清单草案、权限清单与平台范围；Discussions 答疑。
- **评审体验**：合并请求模板检查清单（双语同步、生成物重跑、契约测试、性能未回归）；CI 分阶段反馈（lint 与类型 ≤ 1 分钟、单元测试 ≤ 3 分钟、全量 ≤ 10 分钟）；首次贡献自动欢迎；维护者 48 小时内首次响应（PR 一般响应；安全报告按 §6.3 时限：24 小时确认、72 小时初评）；评审聚焦契约与边界，格式由工具保证。
- **发布与署名**：`roost publish` 一条命令完成打包、签名与索引提交；变更集自动生成变更日志与版本；贡献者名单自动维护（含翻译贡献）。
- **带练机制**：官方模块文档提供修改与扩展指引；定期发布入门模块任务；外部模块入选精选的标准公开。
- **翻译贡献**：英文文档接受社区修正；术语变更须维护者确认；待校对段落使用 `lang:en` 标注。

### 2.14 自动化与生成

**原则**：源头唯一（源码、清单、变更集、术语表）+ 生成物入库 + `check:gen` 重跑比对无差异；生成文件带 `@generated` 标记，CI 发现手改生成物即提示修改源头。

| 生成物 | 源头 | 生成命令 | 触发 |
|---|---|---|---|
| `docs/api/` | 类型与注释 | `pnpm gen:api` | 合并请求 / 文档部署 |
| `docs/CODEMAP.md` | 包结构与导出 | `pnpm gen:codemap` | 同上 |
| `@roost/sdk/schemas/*.json` | zod 定义 | `pnpm gen:schemas` | 同上 |
| 市场索引（版本、SHA256、描述、权限、平台） | 模块清单与包文件 | `roost-depot build-index` | 市场仓推送 / 发布 |
| `SHA256SUMS` | 发布产物 | `pnpm sums` | 发布流程 |
| `CHANGELOG.md` / `RELEASE_NOTES.md` | 变更集 | 变更集工具 | 合并主干后自动开版本发布请求 |
| 版本号、徽章、依赖版本 | 包清单与依赖目录 | 变更集工具 + `pnpm gen:badges` | 发布请求 |
| 安装包（Windows / macOS / Linux / Android） | 源码与组合包清单 | CI 矩阵构建 | 标签 / 发布请求 |
| `llms.txt` / `llms-full.txt` | 文档与 README | `pnpm gen:llms` | 合并请求 / 文档部署 |
| 文档站 | `docs/` | 部署 Action | 主干推送 |
| `CONTRIBUTORS.md` | 提交历史 | 贡献者机器人 | 合并请求 |
| 语言键校验 | 源码与语言包 | `pnpm check:i18n` + 机器人评论 | 合并请求 |
| `docs/index.json` / `docs/glossary.json` / `docs/adr/index.json` / `docs/rfcs/index.json` | 文档 front-matter 与目录 | `pnpm gen:docs-index` | 合并请求 |

> 上表中 `pnpm gen:api`、`pnpm gen:schemas`、`pnpm gen:notices`、`pnpm gen:llms`、`pnpm gen:badges`、`llms-full.txt`、`CONTRIBUTORS.md`、市场索引、安装包矩阵、文档站与 `docs/glossary.json` / `docs/adr/index.json` / `docs/rfcs/index.json` 均为**规划目标态**生成器与生成物，尚未实现；当前已实现的生成物为 `docs/CODEMAP.md`（`pnpm gen:codemap`）、`docs/index.json`（`pnpm gen:docs-index`，仅覆盖 `docs/` 下带 front-matter 的文档）与 `docs/commands.json`（`pnpm gen:commands`）。
| 依赖升级 | 依赖目录 | Renovate / Dependabot | 定时 |
| 发布（标签、说明、校验和、市场、站点） | 发布请求合并 | 发布 Action | 发布请求合并 |

**流水线**：合并请求分阶段（lint + 类型 + `check:gen` ≤ 1 分钟；单元与契约测试 ≤ 3 分钟；全量含三端、便携测试档、基准与兼容矩阵 ≤ 10 分钟）；主干合并后变更集机器人自动开版本发布请求；发布请求由维护者合并；合并后发布 Action 自动打标签、生成说明与校验和、构建多端安装包、更新市场索引与文档站；夜间任务运行基准回归、兼容矩阵、模拟平台与模拟 AI 端到端冒烟与链接检查。生成器自带快照测试。

**文档自动化**：README 模块表、组合包表、徽章与目录由清单生成；市场卡片由清单生成；翻译采用机器起草、术语校验、维护者校对流程，缺失英文文档即阻断或由机器人开草稿请求。

**人工决策边界**：契约、权限、许可变更，发布请求合并，签名密钥，审核上架。

### 2.15 同接口多实现

- **能力接口**：每类能力有版本化接口——`memory@1`、`tts@1`、`asr@1`、`ai.chat@1`、`adapter@1`、`ui@1`、`storage.kv@1`、`files.store@1`（§2.2 文件层）、`identity@1`；接口定义在 `@roost/sdk`，附契约测试。
- **多实现并存**：同一接口可有多个实现模块，例如 `memory-sqlite` / `memory-vector` / `memory-json` / `memory-cloud`；`tts-edge` / `tts-piper` / `tts-gpt-sovits`；`asr-whisper` / `asr-sherpa`；`ai-openai` / `ai-anthropic` / `ai-ollama`。市场按能力分组展示同类实现，组合包仅指定默认实现。
- **选择与切换**：实例配置 `services: { memory: "memory-vector", tts: ["tts-piper", "tts-edge"] }`，首个为主实现，其余为回退链；`roost service list/set`；切换走热重载，数据迁移由实现提供 `migrate(from, to)` 或经 `roost data export/import` 完成。
- **冲突规则**：实例默认每接口激活一个实现，会话或群配置可覆盖（优先级：会话覆盖 > 群配置 > 实例默认）；按路由只选一个执行者；多实现同时提供同一接口且未配置时，报错并列出候选，不静默选择；路由型实现（如 `ai-router`）本身也是模块。热更新先校验新实例再切换，进行中的回合由原执行者收尾，失败保持旧实例运行。
- **版本演进**：`memory@1` 与 `memory@2` 允许并存过渡，实现声明所提供版本，内核按消费者 `requires` 匹配。
- **会话服务同样多实现**：`session-builtin`（独立运行：按群 / 私聊建会话，SQLite 持久化）与 `session-dsh`（DSH 插件形态：一个群对应一个 DSH 会话，与原插件语义一致），由 `services.session` 选择（§5.12）。
- **身份与记忆关联服务**：`identity@1` 默认 `identity-registry`（显式身份绑定，权限/审计口径）；`person@1`（或记忆服务的关联能力）默认 `memory-link`（AI 可参与的可逆记忆关联，支持 propose/confirm/revoke），另有 `identity-federated`、`person-graph`、`identity-none` 可选实现；接口与语义见 §5.13。
- **服务多实例与按范围覆盖**：同一能力允许多个实例并存（同名服务多实例）；模块或会话可按需覆盖配置（如不同群使用不同 `memory` 实例、不同 `tts` 后端），优先级沿用「会话覆盖 > 群配置 > 实例默认」；实例间状态隔离，切换不影响其他实例；场景测试须含同服务多实例并存的交互场景。

### 2.16 开源复用优先

- **原则**：能复用不重造。顺序为 `wrap（封装为模块适配）→ adopt（直接采用）→ fork（小补丁并回推上游）→ rewrite（最后手段，须架构决策记录）`。
- **决策记录**：`docs/reuse-decisions.md`（能力、候选、许可、维护活跃度、结论与理由）；`docs/upstreams.json` 机器可读（项目、地址、许可、取用范围、固定提交、同步策略）。
- **候选清单**（许可为参考值，以仓库当前许可为准，接入时经 `roost audit --licenses` 机检）：

| 能力 | 候选项目 | 许可（参考） | 复用方式 |
|---|---|---|---|
| AI 接入 | Vercel AI SDK、各提供方 SDK、MCP TypeScript SDK | Apache-2.0 / MIT | L2 模块直接依赖；L1 以内置 `fetch` 实现 openai-compatible |
| 平台适配 | grammY、discord.js、@slack/bolt、matrix-js-sdk、Satori（@satorijs/core） | MIT / Apache-2.0 | 封装为 `adapter-*` 模块；`adapter-satori` 对接多平台；OneBot 等仅走协议边界 |
| 存储 | `node:sqlite`、drizzle-orm / kysely、sqlite-vec | MIT / Apache-2.0 | `storage-sqlite` 参考实现；`memory-vector` 向量模块 |
| 媒体 | sharp、markdown-it、silk-wasm、ffmpeg（系统安装，不再分发） | Apache-2.0 / MIT / LGPL | 模块自带依赖，经 Depot 安装 |
| 语音与翻唱 | whisper.cpp、faster-whisper、sherpa-onnx、piper、GPT-SoVITS、CosyVoice、Applio | MIT / Apache-2.0（以仓库为准） | `asr-*`、`tts-*`、`song-cover` 引擎后端（进程隔离，桌面） |
| 浏览器 | Playwright | Apache-2.0 | `tool-browser` 模块 |
| 搜索 | SearXNG | AGPL-3.0 | 作为外部服务对接，不复制代码 |
| 桌面与移动外壳 | Tauri 2、Electron（备选）、QuickJS-ng / Hermes | MIT / Apache-2.0 | 外壳直接采用 |
| 校验、测试与工具 | zod、vitest、i18next、changesets、REUSE | MIT / Apache-2.0 | 开发依赖或 SDK 依赖 |
| 已有资产 | aurabot V2（MIT，30 模块、7 适配器）、qq-bot-roost、dsh-roost、插件仓 31 个插件、dsh-roost-personas | 自有（可重许可 MPL-2.0）/ MIT | 迁移或改写，保留归属 |

- **复用不等于照抄**：统一封装为模块接口；上游更新经 `docs/upstreams.json`（规划目标态，建立后启用）跟踪，每次次版本发布评估升级。
- **不自研清单**：SQLite 驱动、HTTP / WebSocket 客户端、Markdown 渲染、加密、图片编解码、ASR / TTS 推理引擎、浏览器自动化、各平台协议 SDK。

### 2.17 许可合规与署名机制

**主许可（已定）**：核心（`@roost/kernel` 与基础包）、官方模块与 `@roost/sdk` 采用 **MPL-2.0**（文件级 copyleft）。旧线（qq-bot-roost、dsh-roost、插件仓）已发布版本保持 AGPL-3.0-only 不变；新线自有代码由版权方重许可为 MPL-2.0。选择理由：① 修改 MPL 覆盖文件须以 MPL 公开（分发时触发源码提供义务；项目另行要求官方仓库公开，属自主政策而非许可义务）；② 更大作品（组合包、专有模块）可自由组合，专有模块可在 in-process 运行；③ §3.3 次级许可使 MPL 代码可被 GPL-2.0 / GPL-3.0 / LGPL / AGPL 吸收；④ §2.1(b) 专利授权；⑤ 不触发 AGPL 式网络源码义务。义务：修改过的 MPL 文件须以 MPL 公开（`sourceUrl` 与源码仓）；分发时附 MPL 文本与源码获取方式。

**出库许可**：核心、官方模块与 SDK 为 MPL-2.0；文档 CC-BY-SA-4.0（或 CC-BY-4.0，待定）；示例代码 MPL-2.0 或 MIT；应用"关于"页提供 MPL-2.0 文本、源码链接与第三方声明。

**入库许可**：

- 允许：MIT / ISC / BSD-2/3 / Apache-2.0（保留 NOTICE 并标注修改）/ 0BSD / Unlicense / CC0 / MPL-2.0（保留文件头，同文件改动须开源）；LGPL 仅动态链接或独立进程且保留可替换权利；GPL-2.0-only / GPL-3.0-or-later / AGPL-3.0 可作独立模块或独立进程，并入官方核心或官方模块须评审并按对应 copyleft 分发。
- 禁止进入官方仓：SSPL、BUSL、Commons Clause、非商业许可、无许可；模型与资产单独标注，非商业资产不进入默认组合包。
- 进程边界：GPL 类工具仅作独立进程调用（用户自装或安装器从上游获取，不再分发），不复制代码；外部协议实现仅走协议对接。

**署名机制**：

- 文件头 SPDX：自有 `// SPDX-License-Identifier: MPL-2.0`，第三方按原许可；移植文件注明来源项目、地址、提交、原许可与版权人。
- 模块包内含 `LICENSE`、`NOTICE`（上游有则必须带）、`CREDITS.json`（`{upstream, url, license, commit, authors, modified}`）；清单必填 `license`、`upstream`、`attribution`。
- `pnpm gen:notices` 扫描全部依赖、移植代码与资产，生成 `THIRD-PARTY-NOTICES.md`、应用内"开源许可"页（`roost licenses`）与文档站许可页，并随发布产物附带。
- 资产许可：人格、音色、模型、字体、表情包须逐项标注 `license`、`source`、`author`；`CREDITS` 随组合包分发。
- 门禁：`roost audit --licenses`（未知或不兼容许可、Apache 缺 NOTICE、缺署名、MPL / GPL 类缺 `sourceUrl` 即阻断）；`reuse lint`（SPDX 头全覆盖）；`gen:notices` 一致性。
- 上游跟踪：`docs/upstreams.json` 记录固定提交与许可；上游变更许可不自动升级，触发人工评审；每次次版本发布复核。

- **MPL 义务边界**：MPL-2.0 的源码提供义务仅在分发 MPL 覆盖文件时触发（附源码或获取方式）；"官方仓库公开"是项目自主要求，不等同于 MPL 义务，二者分别写明。

**模块自定许可（允许上架，含专有与闭源）**：

| 模块许可 | in-process / worker | process |
|---|---|---|
| MIT / Apache-2.0 / BSD / ISC / 0BSD / MPL-2.0 / LGPL（可替换文件） | 允许 | 允许 |
| 专有 / 闭源商业 / source-available（BUSL / SSPL / Commons Clause） | 允许（标 `non-oss`，显式信任后安装） | 允许 |
| GPL-2.0-only / GPL-3.0-or-later / AGPL-3.0 | 允许（提示合并分发的整体义务；AGPL 模块网络使用须提供源码） | 允许 |
| 无许可 | 禁止 | 禁止 |

- 文件级 copyleft 仅约束 MPL 文件本身，模块作为更大作品可专有；隔离档仅按信任级与能力选择（第三方默认 worker 属 1.x 开放不受信任插件后的目标态；0.x 仅运行受信任代码，`spawn` 或重依赖用 process），与许可解耦。
- 清单字段：`license`（SPDX，必填）、`licenseClass: "oss" | "source-available" | "proprietary"`、`sourceUrl`（MPL / GPL / AGPL 类必填）、`attribution`。
- 市场与安装：卡片展示许可徽章与源码链接；安装确认页展示许可与权限；支持"仅 OSI 开源"筛选；模块升级更换许可（如 MIT 转 BUSL）标红提示、保留历史、允许锁定旧版。
- 组合包分发：自动聚合全部模块许可进 `THIRD-PARTY-NOTICES.md` 与"关于 → 开源许可"页；含专有模块时导出提示。
- 门禁：`roost audit --licenses` 按上表校验；专有或 source-available 模块未标 `non-oss` 拒绝上架。
- 官方组合包许可边界：官方 Flavor 仅包含宽松许可、MPL-2.0 与专有（`non-oss`）模块；**GPL / AGPL 模块仅由用户自行安装，不进入官方组合包**，避免官方分发整体被 copyleft 化；`roost build` 用户自选组合含 GPL / AGPL 模块时给出整体义务提示。
- 重许可核对：新线移植旧线（qq-bot-roost / dsh-roost / 插件仓）自有代码并重许可为 MPL-2.0 前，核对历史贡献的版权归属；存在外部贡献者代码的文件保留原 AGPL 或取得授权后再重许可。

**声明**：以上为工程政策，不构成法律意见；对外发布前须完成合规确认（MPL 文件级义务、GPL / LGPL 边界与专有模块分发条款）。

### 2.18 分发渠道与更新

| 端 | 渠道 | 更新方式 |
|---|---|---|
| Windows | GitHub Releases 安装包（NSIS / MSI）、winget、scoop、便携版 | 内置更新器加签名校验 |
| macOS | DMG（公证）、brew tap | 内置更新器 |
| Linux | AppImage、`.deb`、`.rpm`、apt 源、AUR、Flatpak、Snap | 包管理器与内置更新器 |
| 服务端 | Docker（GHCR）、`host-node` 便携包（Node SEA 单文件可执行，待验证） | 镜像标签与自动拉取 |
| Android | APK 直发（GitHub Releases），后续应用商店 | 应用内检查更新 |
| iOS | TestFlight，后续 App Store（商店版仅带内置模块） | 系统更新 |
| 模块与组合包 | 官方 feed 与社区 feed（`roost feed add`） | Depot 与市场；`roost update` |

- **灰度与回滚**：按组合包、平台与比例灰度（5% → 25% → 100%），健康检查失败自动回滚；模块版本可 `roost yank` 熔断（市场下架加客户端黑名单）；用户可锁定版本。
- **更新安全**：产物签名、来源证明与 SHA256 校验；校验失败拒绝安装；更新不覆盖数据目录。
- **分发即构建**：所有渠道由同一发布 Action 从同一产物派生，不手工上传。

### 2.19 核心语言与运行时选型

**结论**：内核与全部模块采用 TypeScript（strict），运行于 Node ≥ 24（LTS）；CPU 热点按需以 Rust / WASM / 独立进程外挂，不重写核心。

| 选项 | 开发效率 | 运行效率（机器人负载） | 移动端 | 结论 |
|---|---|---|---|---|
| TypeScript on Node 24 LTS | 最高：存量约 4 万行 TS/JS 可直接拆解；aurabot 30 个 MIT 模块可移植；类型即文档；Node 24.12 起类型剥离稳定，可直接运行 TS | 足够：负载以 I/O 等待为主，V8 JIT 下链路开销 P95 ≤ 15ms 可达标 | 同一份 JS 可运行于 QuickJS / Hermes / JavaScriptCore | 主选 |
| Rust 内核 + WASM / JS 模块 | 最低：全部重写，既有资产不可用 | CPU 密集更强；启动与内存更小（约 5–20MB 对 Node 40–80MB） | 原生支持好，模块生态受限 | 不选（仅音视频或边缘设备内核场景重新评估） |
| Go 内核 | 中：需重写，插件仅能经 IPC / WASM | I/O 并发强，单进程事件循环已足够 | 生态弱 | 不选 |
| Bun 运行时 | 中：Node 兼容但原生模块与边缘行为有差异 | 启动更快、内存略低 | 无移动端嵌入方案 | 仅作 `host-node` 可选运行时 |
| Python | 低：资产重写，分发与移动端受限 | 异步开销较大 | 困难 | 不选 |

- 机器人框架为 I/O 密集型，瓶颈在平台接口与模型响应；CPU 热点仅四类——音视频编解码、向量检索、分词与模型推理、大文本解析——均位于 L2 模块或 process 档，用 Rust（napi-rs）、WASM 或独立二进制实现，对外保持可替换模块接口。
- TypeScript 实践：TypeScript 为唯一源码真相，`tsc` 生成 `dist/` 发布产物（测试直接运行 TS 源，`dist/` 用于发布与 CLI 冒烟），不保留双份真相；strict 模式；`node:sqlite` WAL；`worker_threads` 隔离重负载（属目标态隔离能力，按隔离档演进接入）；`fetch` / `WebSocket` 连接复用；流式直通；零拷贝 `Buffer`；消息段结构化对象；基准门禁防回归。
- Rust 引入条件：性能剖析证明某热点占 CPU 超过 20% 且 TypeScript 优化到顶，以 napi-rs 扩展或独立进程模块实现。
- Bun 定位：`host-node` 可选运行时（`roost --runtime bun`），非基线；持续集成以 Node LTS 为准。

### 2.20 文档体系与 AI 可读索引

**存放规范（面向机器阅读）**：

- 全部文档为纯 Markdown（UTF-8、LF），一事一文件、普通文档单文件 ≤ 400 行；规划主文（`type: plan`）与英文摘要（`type: plan-summary`）豁免该上限。H1 唯一，H2 / H3 语义化；代码块标注语言；图使用 Mermaid 文本而非图片。
- front-matter 适用于 `docs/` 下结构化文档与含 front-matter 的包 README：`id`（稳定文档编号，如 `ARCH-002`）、`title`、`lang`、`type`（tutorial / how-to / reference / explanation / adr / rfc / policy / plan / plan-summary / package-readme / readme / postmortem / convention）、`status`（draft / active / deprecated）、`updated`、`tags`、`summary`（一句话摘要）、`related`（相关文档 id）。根 `README` / `CONTRIBUTING`、`AGENTS.md`、`SECURITY.md`、`CODE_OF_CONDUCT.md`、`NOTICE`、根 `rules/*`（以 SPDX 注释标识）、`docs/CODEMAP.md`（生成物）与 `scenarios/README.md` 不带 front-matter，为规范豁免对象。
- 双语配对：`foo.md`（`lang: zh-CN`）与 `foo.en.md`（`lang: en`）成对存在；英文文档 id 为中文 id + `-EN` 后缀（如 `GLOSSARY` / `GLOSSARY-EN`、`ROOST-PLAN-001` / `ROOST-PLAN-001-EN`）；`related` 双向互指；英文侧以 `translationOf` 指向中文 id。当前 `translationOf` 覆盖 `docs/` 配对文档与已补齐的包 README（如 `host-android`），其余包 README 配对暂以 `related` 关联，后续统一补齐。规划主文与摘要的篇幅、编号、关联与标题检查规则随本节执行，摘要与主文的差异以主文为准。
- 目录分层：现状为 `docs/`（概念与架构，含 `docs/adr/`、`docs/conventions/`、`docs/plan/`、`docs/postmortems/`）、根 `rules/`（规则库）与 `docs/GLOSSARY.md` / `docs/GLOSSARY.en.md`（术语表）；`docs/dev/`、`docs/api/`、`docs/rfcs/`、`docs/policies/`、`docs/operations/`、`docs/parity/`、`docs/reports/`、`docs/reuse-decisions.md`、`docs/upstreams.json` 均为规划目标态目录/文件，建立前不作为引用依据。

**索引与发现（三层）**：

1. `llms.txt`（仓库根）：按 llmstxt.org 约定给外部 AI 的入口——项目一句话、核心概念、按任务分组的文档链接（改模块、写适配器、接 AI、调权限、发版）与硬约束摘要。双语 `llms.txt` 与 `llms-full.txt` 为规划目标态。
2. `docs/index.json`（`pnpm gen:docs-index` 自动生成）：`docs/` 下带 front-matter 的结构化文档索引（不含 `docs/CODEMAP.md`），每项 `{id, title, lang, type, status, updated, tags, summary, related, path, hash}`；根文档、`rules/`、包 README 与 `scenarios/README.md` 当前不在覆盖范围内。`docs/glossary.json`、`docs/adr/index.json`、`docs/rfcs/index.json`、`docs/CODEMAP.json` 为规划目标态生成物，落地前不存在。机器可读、可 diff、可被 AI 直接加载。
3. `AGENTS.md`（仓库根）：人读路由表——"要改 X 先读 Y 再看 Z"，指向上述索引与文档 id；每包 `AGENTS.md` 为规划目标态。

**一致性门禁（`check:docs`，当前已生效部分）**：根文档配对（README / CONTRIBUTING）、`docs/` 与 `rules/` 中英配对、`docs/` front-matter 必填字段（`id`、`title`、`lang`、`type`、`status`、`updated`、`summary`）、`lang` 取值（zh-CN / en）、英文 id 为中文 id 或中文 id + `-EN`；相对链接存在性与标题锚点校验（忽略代码围栏/行内代码与外部链接，拒绝 `../` 越界，支持 URL 编码与中文标题 slug）、全仓 `*.md` 与 `llms.txt` 禁词/过程痕迹扫描（私有路径、过程口吻、旧版本旧术语、内部任务号，精确豁免 `dmScope: main` 的「主人主会话」）、规划单一最新版本与 `docs/GLOSSARY` 中英条目一致、README 中英 CodeScene 平均/热点动态徽章与 ci/codecov 徽章校验；`docs/index.json` 重跑一致（`pnpm gen:docs-index --check`）。Mermaid 可解析、单文件行数上限、`related`/索引一致性检查为规划目标态（当前依赖评审与人工核验）。文档变更与代码同请求提交；修改清单、Schema 或 CLI 参数未更新对应参考文档即阻断。

**AI 读取路径（写入根 `AGENTS.md`）**：先读 `llms.txt` → 按任务查 `docs/index.json` 选定文档 id → 读 `AGENTS.md` 路由表 → 修改代码 → `roost test` 自证；大文档按 `id` 引用而非复制，避免多处漂移。

### 2.21 代码质量与覆盖率（CodeScene + Codecov）

**工具接入**：仓库接入 CodeScene（代码健康分析、改动集质量门禁、热点与耦合分析，并通过 CodeScene MCP 供 AI 改码前查询、提交前保护、PR 前分析）与 Codecov（覆盖率上传、按包 flags 与组件划分、PR 评论与状态检查）。

**CodeScene 门禁**：

- 每个合并请求触发 CodeScene 分析；**改动集 CodeHealth 不得下降**（不允许出现 degraded 文件）；核心包（`kernel`、`sdk`、`depot`）新增文件目标 CodeHealth ≥ 9.0。
- 单文件行数上限与复杂度阈值由 CodeScene 规则与 lint 双重约束；热点文件（变更频繁且健康度低）每季度评审并排期重构。
- 修改核心代码流程：改前查 `code_health_score` → 提交前 `pre_commit_code_health_safeguard` → 提 PR 前 `analyze_change_set`，无 degraded 方可提交。

**Codecov 门禁**：

- 当前生效口径：`codecov.yml` 仅 default 项目——project ≥ 80%（阈值 1%）、patch ≥ 85%；`pnpm test:coverage` 按 `packages/*/src/**/*.ts` 统计并产出 lcov 上传。
- 按包 flags（`kernel`、`sdk`、`depot`、`host-node`、`adapter-qq`、`ui-web`、`providers`）、Cobertura 报告与核心包（kernel / sdk / depot）project ≥ 90% 为规划目标态。
- 排除项仅限生成物、类型声明、测试与基准代码；修改 `codecov.yml` 排除规则须 CODEOWNERS 评审；覆盖率报告随 PR 评论展示。

**门禁级别（当前已生效 vs 规划目标态）**：当前 CI 实际执行 `install --frozen-lockfile → build → test:scenario → typecheck → check:gen → check:gates → test:coverage` 并上传 Codecov（上传步骤 `continue-on-error`）；分支保护必需检查为 `test`、`CodeScene Code Health Review (main)`（CodeScene GitHub App 提供）与 `codecov/patch`。CodeScene 改动集门禁进入 CI 独立步骤、Codecov 按包 flags 与核心包 project ≥ 90% 目标为规划目标态；`check:docs` 文档一致性门禁（链接/锚点、禁词痕迹、版本术语与徽章）已在 `check:gates` 中生效，夜间健康/覆盖率趋势报告仍按目标态推进。

### 2.22 前端架构与界面扩展（前后端分离、主题、插件界面）

**前后端分离**：

- 后端只暴露版本化接口：`/api/v1/*`（REST / JSON，OpenAPI 3.1 自动生成并随 CI 校验）；`/api/v1/events`（WebSocket / SSE：消息、状态、日志、任务进度）；`/api/v1/ui/registry`（已启用模块的界面贡献清单）；`/api/v1/ui/actions/<module>/<action>`（声明式页面动作统一入口，权限校验与审计）；`/api/v1/ui/assets/<module>/*`（模块静态资源，哈希缓存与签名校验）。
- 前端为独立构建产物，不内嵌于内核；`ui-web`、`ui-desktop`（Tauri WebView）、`ui-mobile` 共用同一套接口与界面注册表；`ui-cli` 不消费注册表；第三方可基于同一接口实现自有前端或客户端。
- 类型链路：后端路由与 schema（zod）→ OpenAPI → 生成 `@roost/api-client`（TypeScript 类型与客户端）→ 前端直接使用；`roost api-check` 对 HTTP 接口做破坏性变更检测（与 SDK 同一门禁）。
- 认证与权限：本地会话令牌与一次性界面令牌；所有动作后端二次鉴权，前端隐藏仅为体验，不构成安全边界。

**主题与样式自定义**：

- 设计令牌（design tokens）：CSS 变量加语义命名（颜色、间距、圆角、字体、阴影、密度、动效、明暗）；主题即一组令牌（JSON）。内置明、暗、跟随系统、高对比；用户可在面板修改令牌并导出 / 导入主题包（`roost theme export/import`）；模块可贡献限定作用域的令牌片段。
- 模块界面必须使用令牌与 `@roost/ui` 组件，禁止硬编码颜色与全局 CSS 选择器；样式隔离按贡献形态采用 CSS Modules、Shadow DOM 或作用域前缀。
- 整套前端可替换：`ui-web` 本身是模块，可替换为其他实现（官方或第三方主题 / 皮肤包）。

**插件组合后界面的加入方式（三档扩展）**：

| 档 | 形态 | 适用 | 隔离 | 体验 |
|---|---|---|---|---|
| 声明式（首选） | 清单声明 `ui.pages` / `ui.widgets` / `ui.slots`，页面以 JSON Schema / DSL 描述（表单、列表、图表、卡片、按钮绑定 `ui/actions`），宿主内置渲染器 | 配置页、状态卡、列表、图表、设置表单（覆盖多数模块） | 无脚本，天然安全且主题一致 | 与宿主完全一致 |
| 远程 ES 模块（微前端） | 模块提供 `ui/entry.js`（ESM，外部依赖为宿主共享的 `@roost/ui` 与运行时），宿主动态导入并挂载到 slot | 需要复杂交互的官方或已审核模块 | Shadow DOM 与受限接口 | 接近原生 |
| iframe 沙箱 | 模块自带 HTML / JS 页面，宿主以 iframe 承载，经 postMessage RPC 与一次性令牌调用后端 | 第三方或社区模块、旧扩展页面协议兼容垫片 | 样式与脚本完全隔离 | 略差，可接受 |

- **注册与渲染流程**：内核启动 → 收集已启用模块的 `ui` 贡献 → `ui-web` 启动时拉取 `/api/v1/ui/registry` → 按 slot 渲染（侧栏、仪表盘卡片、设置标签、模块配置、消息动作、命令面板）→ 贡献声明 `uiApi` 版本（宿主组件版本范围）、`order` / `priority` 与 `when`（能力、权限、平台条件）→ 同路由冲突报错；禁用或卸载模块即移除其界面；权限不足时隐藏且后端拒绝。
- **共享组件与版本**：宿主提供 `@roost/ui` 设计系统（按钮、表单、表格、图表、对话框、Toast、布局）与 `uiApi` 版本；代码贡献只声明依赖，不各自打包 React 等运行时；`uiApi` 变更走契约版本与兼容矩阵。
- **DSH 形态**：`ui-dsh` 通过 DSH 面板 slot 贡献页面，首期仅支持声明式与 iframe 两档（ESM 档用于独立 WebUI 与桌面形态）；`dsh-edition` 面板体验与原插件对齐。
- **旧协议兼容**：dsh-roost 扩展的 `page.html + actions` 由 iframe 档垫片承接，迁移后可改写为声明式或 ESM。
- **前端技术基线**：React + TypeScript + Vite + TanStack Query；设计系统以令牌为源、Radix 原语为交互基础；构建产物静态托管，可独立替换（选型见 T-23）。

### 2.23 测试体系（场景覆盖、组合冲突可见）

**原则**：每项功能交付 = 代码 + 契约测试 + 场景用例 + 组合交互测试 + 场景文档；测试以"正式场景中尽可能多的使用场景"为设计目标，并以"模块组合后的冲突可见"为验收目标。所有层均在统一沙箱（§2.24）中运行，人（界面）与 AI（命令行 / 接口）使用同一套沙箱能力。

| 层 | 内容 | 工具 / 方式 | 运行时机 |
|---|---|---|---|
| 单元测试 | 纯函数、schema、工具、解析器 | Vitest；覆盖率由 Codecov 管 | 每次 PR |
| 契约测试 | 模块与内核（`service@major`）、适配器与内核、前端与 `/api/v1`、UI 贡献与 `@roost/ui`（`uiApi`） | 消费者驱动契约（Pact 方式，消费者记录期望、提供方验证）+ JSON Schema 校验；`oasdiff` / `roost api-check` 检测 OpenAPI 破坏性变更；Schemathesis 风格属性测试校验"无 500、状态码与响应符合声明" | 每次 PR |
| 场景测试（场景目录） | 每个功能以 YAML 场景声明 `given`（平台、会话类型、权限、已启用模块、人格与记忆初态、模型脚本）、`when`（事件序列：消息、定时、撤回、入群、并发、重复投递、乱序）、`expect`（断言字段，见 §2.25：回复或不回复、分段、引用、@、延迟窗口、副作用：记忆写入、账本、面板状态、权限拒绝） | `roost test:scenario` 在沙箱运行：内存内核 `createTestHost`、`adapter-sandbox` 假平台、`fake-llm`（脚本化或录制回放）、虚拟时钟控制延迟与冷却；场景文件位于 `scenarios/<module>/*.yaml`，模块 README 登记"场景覆盖表" | 每次 PR |
| 组合与交互测试 | ① **组合矩阵**：维度包括适配器、对话范式、会话类型、权限、模块对、平台，按两两组合（Pairwise，PICT 方式）生成最小用例集，高风险模块对用三三组合；② **交互测试**：对已知相互影响的模块对（如主动 × 群管禁言、表情 × 出站过滤、记忆 × 人格注入、接话判定 × 冷却）写显式交互场景，结果记入 `docs/parity/interactions.json`；③ **随机组合**：从市场模块随机抽取子集装入沙箱跑通用冒烟场景，断言无崩溃、无重复回复、无越权、启动与内存达标，记录最小复现种子 | `roost test:matrix`、`roost test:fuzz-compose` | PR 抽样；夜间全量 |
| 状态机与属性测试 | 消息管线、会话状态、调度器、Depot 解析等有状态组件，生成任意命令序列对照参考模型断言不变量：每条入站至多一条外发回复（可配）、卸载后无残留监听与定时器、同 ID 重复投递幂等、权限拒绝必留审计、冷却不越界 | fast-check 模型测试（model-based） | 每次 PR（核心包） |
| 故障注入 | 网络失败、平台限流 429、模型超时与 5xx、WebSocket 断线重连、重复与乱序 webhook、磁盘只读、依赖缺失、worker / process 崩溃、慢消费者 | `roost test:chaos`；断言可读错误、重试退避、降级、会话隔离、恢复后一致 | 夜间 |
| 差分回归 | 录制真实会话（dsh-roost / aurabot 历史对话与模型响应 fixture），新框架回放并对比关键断言（回复结构、引用、是否回复、记忆写入、工具调用）；迁移前后与新旧版本对照 | `roost test:replay` | PR 与替换线验收 |
| 模型行为评测 | 脚本化模型负责确定性断言；真实模型用评测集加判定器（规则 + 评分量表），单独在夜间与发版前运行，不阻塞 PR，记录分数趋势 | `roost test:eval` | 夜间 / 发版前 |
| 界面测试 | 组件单测；Playwright 端到端：声明式渲染、slot 注册、主题切换、iframe 沙箱隔离、权限隐藏 | `roost test:ui` | PR（抽样）；夜间全量 |
| 性能与浸泡 | 基准预算；24 小时浸泡（多群并发、内存泄漏检测） | `roost test:bench`、`roost test:soak` | 夜间 |
| 变异测试 | 核心包（kernel / sdk / depot）衡量测试有效性，防止"覆盖率高但断言空洞" | StrykerJS 方式，得分目标 ≥ 70% | 每周 |

**功能完成定义（每项功能必须附带）**：

1. 至少覆盖五类场景：正常路径、边界条件、权限拒绝、故障降级、与其他模块的交互。
2. 场景 YAML 进入 `scenarios/<module>/` 并在 README 场景表登记。
3. 交互矩阵中与该模块相关的模块对已更新（新增或修改交互场景）。
4. 契约变更同步更新 Pact 契约与 OpenAPI。
5. 测试通过，patch 覆盖率 ≥ 85%，改动集无 CodeHealth 下降。
6. `roost audit --tests` 校验模块清单声明的场景数量与维度覆盖，缺项即阻断。

**冲突可见化**：CI 输出"场景覆盖率矩阵"（模块 × 平台 × 会话类型 × 触发方式）与"交互冲突报告"（缺失交互测试的模块对、失败的组合、随机组合发现的最小复现）；夜间输出 fuzz、chaos、soak 与模型评测报告；面板"测试与诊断"页展示最近结果；失败报告附场景 id、随机种子与事件日志。

**测试工具包 `@roost/test-kit`**：内存内核 `createTestHost`、`adapter-sandbox` 假平台、`fake-llm`（脚本化与录制回放）、虚拟时钟、fixture 工厂、快照断言、事件断言助手；模块脚手架默认生成场景模板与交互测试模板。

**门禁**：`must`——单元、契约、场景测试（PR 级）、组合矩阵抽样、`roost audit --tests`；`should`（夜间或发版前）——全量矩阵、随机组合、chaos、soak、真实模型评测、变异测试、界面全量。

### 2.24 沙箱环境（最接近真实的全功能测试场）

**目标**：提供一套"只替换外部边界、其余全部真实"的沙箱，使 AI 或人可以在最接近真实环境的条件下测试全部功能与全部命令。

- **组成**：真实内核 + 真实模块（核心逻辑不 mock）+ 模拟平台端 + 模拟模型服务 + 虚拟时钟 + 独立测试存储。仅平台接口、模型接口、系统时钟与网络出口被替身取代；内核、模块、管线、权限、存储、面板全部走正式代码路径。
- **模拟平台（`mock-platform`，配套 `adapter-sandbox`）**：内置模拟 QQ 官方服务端（WebSocket 网关与 REST：发送、撤回、媒体上传、限流 429、鉴权失败、重复推送、乱序推送）以及 OneBot、Telegram、Satori 模拟端；可扮演任意用户、群、频道、管理员与非授权用户；可注入事件（消息、@、撤回、入群、退群、禁言、定时触发）。模拟协议以真实平台响应录制校准，并由契约测试保证与真实协议一致。
- **模拟模型（`fake-llm`）**：提供 OpenAI 兼容端点；支持按场景匹配的脚本化响应、录制回放、延迟 / 超时 / 5xx / 限流注入、流式分片、工具调用脚本与 token 统计；真实模型评测另行运行（§2.23）。
- **人的入口**：`roost sandbox` 启动后打开 WebUI"沙箱模式"——左侧模拟聊天窗扮演用户发消息，右侧查看事件流、日志、记忆、面板与数据库，并排展示"期望输出 vs 实际输出"差异（§2.25）；支持虚拟时钟推进（时间旅行）、状态快照与恢复、切换模块组合与配置、一键重放场景。
- **AI 的入口**：`roost sandbox --headless --json` 与 `roost test:scenario`；提供结构化沙箱工具（`send_message`、`trigger_timer`、`recall`、`set_permission`、`install_module`、`snapshot`、`restore`、`inspect_events`、`inspect_store`），输出机器可读结果；场景可用 YAML / JSON 编排，可批量运行并生成报告。
- **全功能全命令覆盖门禁**：由内核与模块注册的命令目录生成 `docs/commands.json`（含 CLI 子命令、面板动作、消息指令）；`roost audit --tests` 校验每个命令与公开动作至少有一条沙箱场景，缺项即阻断；沙箱覆盖报告按模块列出命令数、场景数、通过率与未覆盖项。
- **一致性与安全**：沙箱与生产同一内核代码路径，仅边界替身；默认仅监听 `127.0.0.1`，不连接真实平台，不加载真实密钥，使用独立测试数据目录并可一键清空；可选真机冒烟（需凭据）作为夜间补充。

### 2.25 预期输出与对比（Expected vs Actual）

**原则**：每个场景、每个命令、每次迁移都必须声明"预计输出应该是什么样"，并与实际输出做结构化对比；差异可读、可审阅、可追溯。

- **断言字段统一**：场景断言字段统一为 `expect`（§2.23 表格中的 `then` 即 `expect` 的语义描述，不再单设字段）；回复计数区分「逻辑回复」与「实际发送段数」，去重断言按逻辑回复计数，避免误伤多段长消息。
- **期望声明（`expect`）**：每个场景 YAML 必填 `expect`，描述结构化期望：
  - 消息输出：回复段列表（文本、图片、引用、@、按钮）、分段数量与顺序、是否静默（不回复）、发送对象与目标会话；
  - 副作用：记忆写入、日记条目、账本记录、面板状态、调度任务、权限拒绝与审计记录、错误码；
  - 时间窗口：首字节延迟、回复间隔、冷却是否生效（虚拟时钟断言）；
  - 两种写法：显式断言（字段级，适合行为规则）与快照（golden，适合完整输出，存于 `scenarios/<module>/__snapshots__/`）。
- **对比方式**：
  - 确定性部分（脚本化模型、沙箱平台）：逐字段结构化 diff，报告"缺失 / 多余 / 顺序变化 / 值变化"。
  - 非确定性部分（真实模型）：结构断言（段类型、引用对象、是否回复、副作用）+ 评分量表（rubric）+ 阈值，并与基线版本比较趋势，超出阈值才判定回归。
  - 差分对比：旧框架录制回放（dsh-roost / aurabot）与新框架实际输出并排对比；迁移前后输出对比；版本间 golden 对比。
- **展示**：沙箱 WebUI 并排显示"期望 / 实际 / 差异高亮"；命令行 `roost test:scenario --diff` 输出结构化 JSON diff；夜间报告汇总新增、变更与失败的差异项。
- **快照审阅（Approval）**：golden 变更必须经审阅（人或 AI 生成审阅摘要，维护者批准）才能写入；未审阅的快照变更阻断；`roost audit --tests` 校验场景是否包含 `expect`，缺失即阻断。
- **报告内容**：场景 id、输入事件序列、期望、实际、差异、随机种子、模块组合、平台与会话类型、耗时；失败最小复现可直接用 `roost sandbox replay <scenario-id> --seed <n>` 重放。

### 2.26 问题闭环与自我迭代

**原则**：所有发现的问题（缺陷、测试失败、线上事故、审计发现、CodeScene / Codecov 退化、性能回归、AI 发现的问题、用户反馈）都要经过"现象 → 根因 → 举一反三 → 机制修复 → 固化防复发 → 验证 → 度量"的闭环；修复不止于个例，必须消除产生同类问题的机制，并将结论沉淀为规则、门禁、测试与文档，使项目具备持续自我迭代能力。

**问题闭环七步**：

| 步骤 | 要求 | 产出 |
|---|---|---|
| 1 现象与复现 | 最小复现（场景 id、随机种子、日志、输入事件序列），可在沙箱重放 | 复现场景或记录 |
| 2 根因分析 | 因果链（5 Whys），区分直接原因、机制原因、流程原因；确认影响范围 | 复盘文档 `docs/postmortems/NNNN-*.md` |
| 3 举一反三 | 同机制扫描：同类代码路径、同类模块、同类契约、同类配置、同类测试缺口，列出受影响面与排查结论 | 影响面清单（含"已排查无影响"项） |
| 4 机制修复 | 优先修机制（契约、内核、工具、模板、流程），而非仅修个例；同类问题一并处理 | 修复提交 |
| 5 固化防复发 | 至少一项：回归测试 / 场景用例 / 交互测试、lint 规则、CI 门禁、契约检查、模板或检查清单、架构决策记录、文档条目；规则库条目关联复盘编号 | 规则条目、门禁、测试 |
| 6 验证 | 回归测试先红后绿；门禁能拦截同类改动（改坏实证）；沙箱与真机冒烟 | 验证记录 |
| 7 度量 | 记录问题类别、根因类型、修复耗时、是否复发；月度统计 | 健康报告条目 |

**规则库（规则即代码）**：

- 根 `rules/` 维护规则条目（编号、来源复盘、规则描述、对应门禁 / lint / 测试、生效版本）；每条规则必须可执行或可检查，禁止只写口号。
- 规则与门禁同源：CI 门禁、`roost audit` 规则编号、CodeScene 自定义规则、lint 规则由规则库生成或引用；规则变更须评审（CODEOWNERS）。
- 规则季度复核：过时规则降级或移除，防止规则膨胀与误伤；新增规则须有复盘来源。

**复发检测**：

- 每个已修问题保留回归测试与场景（`scenarios/` 与单元测试）；缺陷标签含 `regression` 与根因类别（如 `cause:config-whitelist`、`cause:cache-stale`）。
- 同一根因类别再次出现，触发"机制级"复盘并新增或加严门禁；重复三次以上的类别升级为架构或流程提案（RFC）。
- 发布后指标（崩溃、回滚、`roost yank`、用户反馈）回流到下一轮迭代。

**项目自我迭代**：

- **数据驱动**：测试结果、场景覆盖率、Codecov、CodeScene、性能基准、故障注入、用户反馈汇总为月度健康报告 `docs/reports/health-YYYY-MM.md`，自动列出薄弱模块、热点文件、未覆盖命令与待改进项。
- **AI 参与迭代**：AI 可读取 `llms.txt`、`docs/index.json`、复盘库与规则库，按固定流程提交"四件套"——修复 + 回归测试 / 场景 + 复盘条目 + 规则或门禁更新；AI 不得直接修改门禁与规则（须人工评审合并）；AI 生成的问题同样走完整闭环。
- **迭代节奏**：每个次版本发布做一次回顾（retro），评估问题复发率、场景覆盖率、门禁拦截率、变异测试得分、性能趋势、AI 贡献占比，输出下一轮改进项进入待办或提案；改进项在下一版本验收时复核。
- **文档自更新**：复盘、规则、健康报告进入文档索引（`docs/index.json`）与 `llms.txt`，由生成器维护。

**门禁**：缺陷修复合并请求必须包含回归测试与复盘条目（小问题可简化为问题评论模板，但必须写明根因与防复发项）；`roost audit --postmortem` 校验缺陷修复与复盘编号的关联，缺失即阻断。

### 2.27 隐私与数据治理

- **数据最小化与保留策略**：消息原文、记忆、日记、日志、会话的保留天数按实例与群可配置，默认值在文档中明示；到期自动清理并可手动清理。
- **用户数据权利**：提供 `roost data export-user <user>` 与 `roost data delete-user <user>`（含记忆、日记、会话、账本、素材引用），删除后校验无残留；支持群级数据删除。
- **脱敏**：日志与错误报告对手机号、密钥、令牌、平台 ID 做掩码；导出报告默认脱敏。
- **遥测**：默认关闭（opt-in），仅上报聚合匿名指标（版本、平台、错误码计数），不上报消息内容与标识。
- **加密与密钥**：密钥入系统钥匙串（§2.2）；存储静态加密可选（SQLite 加密或文件级），迁移与备份文件同样加密。
- **第三方与模型边界**：模块访问数据受权限与审计约束；调用外部模型时提示数据出境与区域配置；用户可关闭记忆写入。
- **合规**：遵守平台条款与适用法规（如个人信息保护法、GDPR），提供数据处理说明与隐私政策文档（中英双语）；相关测试场景（导出、删除后无残留、脱敏规则）纳入场景目录。
- **测试数据边界**：公共 CI 默认使用合成数据；真实会话样本须单独授权、脱敏并设置保留期限；删除策略覆盖原文、摘要、向量索引、联动副本、备份与恢复后的数据。

### 2.28 市场模块与 MCP 管理模块

**原则**：市场（浏览、搜索、安装、更新、卸载、发布）与 MCP 管理服务都不内建在内核中，而是作为普通模块实现，内核只提供底层能力（模块加载、Depot、签名与权限校验、注册表客户端接口、配置 schema、审计）。二者均可裁剪、可替换、可单独安装。

**市场模块（`market`）**：

- **职责**：多源 feed 管理（官方、社区、团队 feed，`roost feed add/remove/list`）；索引拉取与签名校验；搜索与分类；安装、更新、卸载、锁定版本、`yank` 处理；质量等级与权限、许可、平台、兼容内核版本展示；发布（`roost publish` 打包、签名、提交索引请求）；安装前权限与许可确认；审核记录展示。
- **形态**：命令行命令组 `roost market search | install | remove | update | info | publish`（`ui-cli` 可用）；WebUI 面板页（`ui-web` 声明式页面，贡献 `market` 路由与仪表盘卡片）；桌面与移动端复用同一模块；`ui-dsh` 通过面板 slot 提供入口。
- **底层与边界**：内核提供 `ctx.market` 服务接口（索引、解析、事务化安装与回滚、权限与签名校验）；市场模块只做交互与流程编排，不绕过内核权限与 Depot；不安装市场模块时仍可用内核底层命令（`roost module add/remove`）与手工 feed 配置。
- **可替换**：官方 `market`、轻量 `market-lite`（仅 CLI 与基础列表）、第三方市场前端均可替换；市场数据源与安装执行分离，换前端不影响已安装模块与锁文件。
- **安全**：安装事务失败自动回滚；安装前展示权限、许可与来源；未签名或未信任 feed 的模块需显式信任；市场模块自身权限最小化（仅 `net` 与 `storage`）。

**MCP 管理模块（`mcp-server`）**：

- **职责**：把 Roost 的管理能力以 MCP（Model Context Protocol）Server 形式暴露，使用户可让支持 MCP 的 AI 客户端直接管理配置、模块、会话、日志与诊断，减少手工操作。
- **工具分级**（"只读"仅表示无写入操作，不等于默认允许；工具发现与实际调用使用同一策略，未授权工具不出现在发现列表且调用被拒绝）：
  - 0.x 默认允许（仅两项）：`roost.status`（脱敏状态与版本）、`roost.module.list`（最小模块清单）。
  - 只读但默认拒绝、按范围另行授权：`roost.doctor`、`roost.market.search`、`roost.config.get`、`roost.config.schema`、`roost.adapter.list`、`roost.session.list`、`roost.logs.tail`、`roost.memory.search`、`roost.persona.list`、`roost.permission.list`、`roost.parity.get`。
  - 写入（按策略确认）：`roost.module.install/remove/update`、`roost.config.set/validate`、`roost.persona.apply`、`roost.session.rebuild`、`roost.instance.restart`、`roost.feed.add/remove`、`roost.market.publish`（需维护者令牌）。
  - 高危（默认拒绝或强制人工确认）：`roost.permission.grant/revoke`、`roost.data.delete*`、`roost.yank`、`roost.license.*`、任意 `spawn` 类工具、发版相关操作。
- **策略与授权**：`mcp.policy: read-only | ask | trusted`（默认 `ask`；0.x 默认 `read-only`）。**0.x 默认仅开放 `roost.status` 与 `roost.module.list`**；其余只读工具须按调用方、机器人、会话及字段范围授权；已有桌面客户端的工具授权不自动转为对外管理授权。写操作在面板或客户端弹窗确认，或由实例所有者配置受信任令牌；新增 feed、安装或更新可执行模块、发布与提权均须操作者明确确认。令牌绑定实例、机器人、会话与工具白名单；所有调用写审计日志（调用方、工具、参数摘要、结果、耗时），日志、参数摘要与审计结果不得携带未授权原文。远程 HTTP 传输默认关闭，开启须核验来源并认证本机连接（`127.0.0.1` 或 TLS + 令牌）；本地 stdio 优先。
- **验收**：只获 A 群授权的客户端无法查询 B 群、私聊或密钥；日志、参数摘要与审计结果不含未授权原文。
- **与内省同源**：MCP 工具的 JSON Schema 由内核与模块注册表生成，与 `docs/commands.json` 同源；`roost mcp serve [--stdio|--http]`、`roost mcp schema` 输出工具清单；`roost audit --tests` 要求每个 MCP 工具至少有一条沙箱场景。
- **沙箱联动**：提供 `sandbox.*` 工具（`sandbox.send_message`、`sandbox.trigger_timer`、`sandbox.snapshot/restore`、`sandbox.run_scenario`），AI 可先在沙箱演练再应用到真实实例（`plan` → 预览差异 → `apply`）。
- **双向区分**：`mcp-server` 是 Roost 作为 MCP Server 对外；`agent-core` 内置的 MCP 客户端是 Roost 作为 MCP Client 消费外部工具（§2.4、§2.16），两者互不耦合。

**测试与验收**：市场模块安装、更新、回滚、信任与许可确认走沙箱场景（mock 平台 + 本地测试 feed）；MCP 模块对每个工具做 schema 校验、权限策略测试与审计断言；`mcp.policy` 各档位在沙箱中各有一条允许与一条拒绝场景。

### 2.29 模块粒度、功能包与依赖清理

**模块粒度与规模预算**：

- **规模预算（目标态与当前门禁）**：规划目标为三级预算——单文件 ≤ 300 行（内核核心文件 ≤ 400 行，硬顶 800 行）、单函数 ≤ 50 行、圈复杂度 ≤ 10、认知复杂度 ≤ 15（CodeScene 规则与 lint 同源）、单模块 `src/**/*.ts` 总行数 ≤ 1200（内核、SDK、基础包）或 ≤ 2000（feature 模块）、文件数 ≤ 12、公开导出 ≤ 20。**当前已生效门禁**：`check-lines` 单文件硬上限 800 行；`check-module-size`（经 `pnpm check:gates` 调用）按基础包 ≤ 1200 行、其余 ≤ 2000 行、文件数 ≤ 12、`index.ts` 导出行 ≤ 30 执行；manifest `budget` 只能收紧、不得超出默认上限。尚未收紧至目标阈值前，以当前门禁阈值为准。
- **超预算即拆**：拆为同包内子文件仍超限时，按「能力分解」拆为多个单一职责模块（例如 `test-kit` 拆 `test-kit-core` 与 `test-kit-scenario`；`adapter-qq-official` 的 token、gateway、openapi、inbound、outbound 可独立演进）。
- **清单字段**：manifest 必填 `budget`（`maxSrcLines`、`maxFiles`、`maxExports`）；`check:module-size` 门禁按包统计并阻断超预算提交；模块元数据（`quality`、`configFlow`、`connectivity`）供市场卡片、`roost audit` 与隐私说明使用。

**功能包（pack）——一个功能可由多个模块组合实现**：

- **定位**：功能包是「功能」的交付单位（模块集 + 默认配置 + 验收场景），与 Flavor 正交：Flavor 决定形态（外壳 + 界面），pack 决定能力。一个功能可由多个单一职责模块协作实现（如陪伴对话 = `agent-companion` + `feature-persona` + `feature-memory` + `feature-mood` + `feature-proactive` + `feature-stickers`；群管 = `feature-group-admin` + `feature-keyword` + `feature-welcome` + `feature-mute`）。
- **清单 `pack.json`**：`id`、`version`、`title`、`modules`（**只引用已发布模块与版本范围，不内嵌代码**）、`defaults`（默认配置）、`scenarios`（验收场景 id 列表）、`provides`（能力聚合）、`license`（聚合许可）、`maintainer`、`sourceUrl`。
- **约束**：pack 本身不运行代码，仅声明模块与配置（参考 VS Code Extension Pack 的纯清单模型）；模块名与版本范围必须可解析；同一能力默认只选一个主实现，pack 可声明回退链；pack 内模块对纳入交互矩阵；卸载 pack 只卸引用归零的模块（Depot 引用计数），默认先 dry-run。
- **命令**：`roost pack list | inspect | add | remove | export`；`roost pack add <pack>` 事务化安装并写入锁文件；`roost pack export <name>` 导出当前模块组合。
- **市场与审核**：市场设 pack 分区；pack 审核清单、配置 schema、场景覆盖与许可聚合（无代码，审核成本低）；pack 签名并锁定版本范围；未签名 pack 仅开发者模式可装。

**依赖清理与引用计数**：

- 区分「显式安装」与「依赖引入」：`roost module add` / `roost pack add` 标记为显式，Depot 自动拉取的依赖标记为依赖；显式安装项不被自动清理。
- `roost deps why <name>` 反查引用链（哪个模块或 pack 引入）；`roost deps autoremove` 清理引用归零的孤儿依赖（默认 dry-run，`--force` 才执行）；`roost module pin <name>` 锁定版本并禁止自动清理与自动更新；`roost deps cleanup` 回收旧版本与缓存（默认保留 30 天，可配置）。
- 卸载模块或 pack 后输出孤儿依赖提示；`roost deps gc` 与 `autoremove` 共用引用图；所有清理操作写审计日志并可在面板回看。

**验收**：`check:module-size` 门禁生效且对超预算包阻断；pack 清单 schema 校验与 `roost pack add` 事务（失败回滚）；`deps autoremove --dry-run`、`pin`、`why` 各有场景用例；同服务多实例并存有交互场景；模块元数据在市场卡片与 `roost audit` 中展示。

## 3. 组合包（Flavor）

| 组合包 | 外壳 | 界面 | 模块组合 | 额外依赖 |
|---|---|---|---|---|
| `lite-cli` | `host-node` | `ui-cli` | qq-official + ai-provider + sqlite | 仅 Node |
| `lite-web` | `host-node` | `ui-web` | 同上 | 仅 Node |
| `dsh-edition` | `host-dsh` | `ui-dsh` | 加 `agent-dsh` 与 dsh-roost 模块集 | 仅 DSH |
| `desktop` | `host-desktop` | `ui-web` + `ui-desktop` | 同上加常用 feature | 安装包自带运行时 |
| `companion` | `host-node` / `host-desktop` | `ui-web` | 加 persona、memory、mood、proactive、stickers、gallery、search | 按模块自动安装 |
| `creator` | `host-desktop` | `ui-web` | 加 voice、song-cover、imagegen、video、ffmpeg、browser | 重依赖，桌面预置或自动安装 |
| `mobile-android` | `host-android` | `ui-mobile` | qq-official + ai-provider + memory-lite + persona | 安装包自带；提供本地机器人能力 |
| `mobile-ios` | `host-ios` | `ui-mobile` | 远程连接与远程面板为主，能力承诺单列 | 安装包自带；不承诺本地常驻机器人能力 |
| `server` | `host-node`（容器） | `ui-web`（可选） | 按需 | 仅 Node |

用户可增删模块、`roost bundle export` 导出组合、分享"做同款"。

> 市场与 MCP 管理服务均为可选模块：`market` 与 `mcp-server` 可加入任意组合包；`lite-cli` 亦可只装 `mcp-server` 作为无界面管理入口。`desktop` / `companion` 默认包含 `market`，`server` 可按需加入 `mcp-server`。
>
> 功能包（pack，§2.29）与组合包正交：组合包决定形态（外壳 + 界面 + 默认模块集），功能包决定能力（模块集 + 默认配置 + 场景）；用户可用「组合包 + 功能包」拼装，也可拆开单装或替换其中某个实现。

## 4. 迁移与经验

### 4.1 资产去向

| 现有资产 | 体量 | 去向 |
|---|---|---|
| qq-bot-roost `ts-src` 中 `qq/`、`api.ts`、`gateway.ts`、`webhook.ts`、`endpoints.ts`、`markdown.ts`、`media-store.ts` | 约 1.7 万行 TS | 第一方 `adapter-qq-official` 与消息模型、媒体参考 |
| `plugin/` 加载器、market、trust/sign、deps-mirror、updater、semver、npm-registry | 同上 | 内核模块加载、市场、Depot、更新器（重写接口，保留经验） |
| `web/` 面板、`roles/levels/config/ledger/message-bus/pipeline/outbound/reply-auto` | 同上 | `ui-web` 模块与内核基础服务 |
| `onebot/` | 同上 | 社区模块 `adapter-onebot` |
| 插件仓 31 个插件 | song-cover、voice-reply、group-admin、persona-*、knowledge、anime-img、imagegen、media-parser、sticker-reply、trpg-forwarder、yunzai-compat 等 | `feature` 模块；优先级：echo / dice（样板）→ group-admin → persona-* → knowledge → sticker-reply → voice-reply → anime-img / imagegen / comfy-draw → media-parser → song-cover → 其余 |
| dsh-roost 1.5.2（332 个文件，约 2.1 万行，`host.ts` 单文件约 1.6 万行） | 大 | 拆为 `host-dsh` 外壳薄层、`ui-dsh` 面板贡献、`agent-dsh` 桥与模块集（memory-journal、autotelic、persona、gallery、ext-bridge、tasks）；不再整体搬迁 |
| aurabot V2（MIT，30 模块、7 适配器、SDK api 3） | 参考源 | 契约蓝本与可移植模块来源；保留 NOTICE 归属 |
| dsh-roost-personas | 人格包 | `persona-pack` 资源包格式 |
| 市场、镜像、签名、CI、测试框架（harness 0.4） | — | 沿用并升级（黄金对话回归、模拟 AI 测试、基准门禁） |

**旧线处置**：qq-bot-roost 1.x 与 dsh-roost 1.x 转为功能冻结的长期支持（仅修复致命缺陷与安全问题），维护窗口至新线功能对齐后 6 个月；dsh-roost 继续作为 `agent-dsh` 的后端存在。提供 `roost import --from qq-bot-roost | dsh-roost` 迁移配置、群设置、人格、记忆与账本。

### 4.2 经验教训与工程规则

| 历史问题 | 新线规则 |
|---|---|
| 修改协议导致所有下游失效 | 跨模块协议与事件先定契约版本与兼容测试；破坏性变更走主版本并附迁移文档 |
| 配置白名单保存静默丢字段 | 配置由 schema 生成读写与校验，禁止手写白名单；未知字段保留并告警 |
| 配置启动时快照，修改后须重启 | 配置热更新走 effect 重载，内核保证可逆 |
| 插件子模块修改后不生效（入口缓存） | 开发模式全链路热重载与文件监听；生产加载器校验模块完整性哈希 |
| 框架与宿主两份镜像实现漂移 | 单一 Depot 实现共享，禁止复制第二份逻辑 |
| 插件各自 `node_modules`；Windows 目录占用导致重命名失败 | 内容寻址存储与引用计数，不就地修改模块目录；更新采用"新版本目录 + 原子切换指针" |
| 运行副本被整包覆盖丢失改动 | 程序目录、数据目录与存储三分离，升级仅替换程序目录 |
| 单文件 1.6 万行巨型文件 | 单文件行数上限 800 行（内核核心更严），模块边界强制 |
| TS 源与 JS 产物分离，修改产物绕过门禁 | TypeScript 为唯一源码真相，`tsc` 生成 `dist/` 发布产物；测试直接运行 TS 源并按 TS 源统计覆盖率，源码不另存 JS 副本 |
| 权限门禁失败导致整轮中止、自有作用域工具漏检 | 权限模型内核层统一；失败降级可解释，不整轮中止 |
| 端口保留段 EACCES 与多实例端口冲突 | 端口探测、高位随机端口与实际端口回读；实例锁判活宁松勿严 |
| 构建产物内嵌原文导致 CRLF 与哈希漂移 | 构建确定性：统一 LF，产物仅存哈希，持续集成双平台比对 |
| 验收测试以注释规避断言 | 验收剥离注释断言，独立探针，红转绿亲验；测试即契约 |
| 依赖安装仅查 PATH 报"缺少 npm" | Depot 多来源链、系统兜底与可读错误指引 |

### 4.3 业界实践参考

| 项目 | 借鉴制度 | 落地方式 |
|---|---|---|
| OpenWrt（包管理自 25.12 起由 opkg 转为 apk；core 与 feeds：packages、luci、routing、telephony、video；ImageBuilder、Firmware Selector、attendedsysupgrade；`PKG_MAINTAINER`；stable / old stable / snapshot 三通道，快照每日构建；论坛与 wiki） | feed 多源、自定义镜像构建、包维护者字段、发布通道、社区分区 | `roost feed add` 支持官方与社区 feed；`roost build` 自定义构建器（本地离线与可选在线服务）；清单强制 `maintainer`，失联标 `orphaned` 可认领；通道 snapshot → stable → lts |
| Homebrew（全部改动人工评审；维护者而非包所有者；季度活跃考核与强制双因素；官方命名空间策展防抢注；6.0 Tap Trust 第三方 tap 默认不信任；bottle 自建与 Sigstore 证明；全量静态检查与工作流安全扫描；依赖更新冷却） | 信任模型、供应链基线、命名空间治理、静态检查 | 官方 feed 强制人工评审与 CODEOWNERS；第三方 feed 与模块默认不信任，`roost trust <module>` 显式信任（绑定 feed 地址与签名密钥）；官方产物由官方 CI 构建并附来源证明；下架名称保留 12 个月；新发布依赖冷却 72 小时；`roost audit` 全量 lint 与工作流扫描、Actions SHA 固定 |
| Home Assistant（Integration Quality Scale 四级，规则可执行，每版自动重算；`config_flow` 配置向导） | 质量分级、规则即代码 | 质量四级 `community → verified → official → core`；`roost audit` 规则编号可执行；市场展示差距；配置向导声明 |
| ESP-IDF / Zephyr / PlatformIO（组件清单、兼容字段、注册表侧兼容检查） | 组件清单与兼容检查 | 清单 `deps`、`platforms`、`engines.kernel`；注册表预计算兼容矩阵，`roost add` 前置给出可读原因 |
| Rust（6 周发布列车、RFC、语义化版本、crater 生态回归） | 发布节奏与生态级回归 | 发版前对市场前 50 与全部官方模块运行生态回归；破坏性变更须提案 |
| Kubernetes（KEP、OWNERS、弃用政策、机器人分诊） | 提案流程、所有权、弃用时间表 | `docs/rfcs/` 模板与状态机（正式流程启用后）；CODEOWNERS；机器人自动打标；弃用政策表 |
| Debian / Arch（Lintian、发布阻塞缺陷；AUR 与官方仓分离） | 机器政策、发布阻塞、社区仓库边界 | `roost lint`；`release-blocker` 标签阻塞发版；社区 feed 与官方 feed 分区展示 |
| OpenSSF / SLSA / Sigstore（来源证明、SBOM、Scorecard、分支保护） | 供应链基线 | 发布产物附 SBOM 与来源证明；Scorecard 徽章；仓库安全基线 |
| conda-forge（staged-recipes 提交评审后自动建独立 feedstock 仓；机器人提更新；角色分层） | 提交即建仓、机器人维护 | `roost publish` 通过审核后自动生成模块索引条目；依赖升级机器人自动开请求 |
| nixpkgs（每包维护者名单、按包自动通知、受影响包自动构建、staging 分支） | 维护者分派与受影响回归 | 清单 `maintainers[]`；合并请求自动通知；`roost review <module>`；`next` 集成分支 |
| GNOME Extensions / Firefox AMO / Obsidian（版本审核队列、评审公开、分级审核） | 审核公开与分级 | 审核记录公开（正式流程启用后）；新模块人工审，更新自动扫描加抽检 |
| cargo-semver-checks / API Extractor（API 报告对比检测破坏性变更） | API 兼容检查 | `roost api-check` |
| OpenTelemetry（指标与链路标准） | 可观测标准 | 指标支持 OTLP 导出（opt-in）；链路追踪覆盖消息处理 |
| Node.js SEA / Node.js LTS（单文件可执行；偶数版长期支持） | 分发简化与支持窗口 | `host-node` 可打单文件可执行；仅支持当前与上一个 LTS |
| Diátaxis / VitePress i18n / Crowdin（文档四类组织、站点双语、社区翻译） | 文档结构与翻译协作 | `docs/` 按教程、操作指南、参考、解释组织并中英配对；文档站 VitePress；可选 Crowdin；Keep a Changelog、Conventional Commits、SemVer |
| Contributor Covenant / all-contributors / Sponsors（行为准则、贡献者记录、赞助） | 社区健康与可持续 | 行为准则；贡献者名单自动维护；赞助入口；关键模块至少 2 名维护者；OpenSSF Best Practices 自评；CHAOSS 指标看板 |
| Deno / WASI（显式能力声明） | 能力式权限 | 与权限清单一致：显式声明、安装授权、可撤销 |

### 4.4 接替对象与基线（三端分别验收）

新线需接替的对象有三个，版本、数据与用户预期不同，必须分别验收，不合并为一个"dsh-roost 替换"口径：

| 现有产品 | 已核对事实 | 应补入的验收 |
|---|---|---|
| Roost-Desktop 1.0.0 | 组件锁定清单记录 DSH 0.2.3-alpha.3、dsh-roost 1.5.0；另有工作区、凭据、MCP 客户端配置与手机联动 | 用现有数据目录副本演练升级：原工作区可打开，工具权限不扩大，无法迁移的凭据列出重新授权提示；若继续内嵌 DSH，先验证宿主升级及本地修改 |
| Roost-apk（Android 0.1.0-alpha.9） | 原生 Kotlin 实现，同群成员模型上下文分别维护；支持离线待同步、设备接管、加密备份 | 保留本机数据与成员隔离；验证"旧桌面配新手机""新桌面配旧手机"能正确协商或明确拒绝 |
| dsh-roost 1.5.2 与 1.5.3 | 自 1.5.2 起要求 DSH ≥ 0.4.0-rc.1；1.5.3 补撤回识别、会话重建归属、工具执行校验、分群去重等修复 | 插件版锁定宿主与提交；以 1.5.2 为比较点时，另把 1.5.3 的关键回归用例列为必过 |

- 现有桌面宿主（DSH 0.2.3）不满足 dsh-roost 1.5.2 的宿主版本要求：桌面准备脱离 DSH 时，优先测试旧数据到 `session-builtin` 的导入；继续内嵌时先验证宿主升级与本地修改。
- 新线与旧两端长期并行时，分别写明维护期、数据目录与更新通道，避免 Desktop 1.0.0 与新线 0.x 混用升级路径。
- 替换入口按产品分别开放：完成哪个旧版本的升级与回退演练，才向该版本用户提供替换入口；旧线支持截止时间跟随对应产品的验收结果。

## 5. 实施计划

### 5.1 实施顺序

总原则：先完成最小基础功能，再以"两种基础对话范式"补齐对话能力；随后以"可替换 dsh-roost"作为首个完整产品目标，验证框架对原有功能的承载能力；确认原有功能均可落地后再做变化与扩展；最后进入桌面形态、移动端与 1.0。

1. 阶段 0：契约与验证（约 1–2 周）
2. 阶段 1：基础对话闭环——AstrBot 式（0.1）
3. 阶段 2：陪伴式对话——aurabot 式（0.2）
4. 阶段 3：dsh-roost 替换线（0.3–0.5）
5. 阶段 4：桌面软件与多形态（0.6–0.7）
6. 阶段 5：移动端与自定义构建（0.8–1.0）
7. 阶段 6：1.0 与生态收尾

### 5.2 阶段 0：契约与验证（约 1–2 周）

内容：三项验证——① `host-node` 与 `adapter-qq-official` 完成 QQ 私聊与群 @ 回显（WebSocket 网关）；② `host-dsh` 以受支持 DSH 宿主完成最小接入并运行同一内核；③ `host-android` 壳运行同一核心逻辑并验证存储与生命周期。其余工作（架构决策记录、单仓骨架、SDK 类型、文档 / 自动化 / 许可 / 质量 / 迁移骨架、`ui-cli` / `ui-web` / Depot 等）逐项标注生效阶段（0.1 或之后），未到生效阶段不阻断原型验收。

退出标准：**仅三项验证通过**并记录环境版本、可运行样例与失败条件；已生效门禁（类型检查、L1 依赖为空、许可审计、CodeScene / Codecov 状态检查）按生效阶段执行；以验证结果决定可冻结的接口范围。

> 排期：市场发布、完整 npm 解析、远程 MCP 写入独立排期；其余骨架项后移，不阻塞首个可用版本。

### 5.3 阶段 1：基础对话闭环（0.1，AstrBot 式）

目标：以最小模块集跑通"消息进入 → 触发判定 → 模型调用 → 回复发出"。

模块：`host-node`、`ui-cli`、`ui-web`、`adapter-qq-official`、`ai-provider-openai-compatible`、`agent-command`（AstrBot 式）、`storage-sqlite`、配置 / 角色 / 所有者、日志与指标；测试：`@roost/test-kit`（`createTestHost`、`adapter-sandbox`、`fake-llm`、虚拟时钟）、`roost sandbox`（模拟平台、模拟模型、沙箱 WebUI 与 `--headless --json` 入口）、场景运行器、基础对话场景目录、`docs/commands.json` 命令覆盖与首批组合矩阵。

能力清单：

- 触发路由：指令前缀、@机器人、关键词、私聊直通、群聊透传（可配置）。
- 会话上下文：按会话（群 / 私聊）独立历史、上下文窗口裁剪、token 计数、系统提示词。
- 模型接入：OpenAI 兼容（`base_url`、密钥、模型名）、流式输出、超时重试、可读错误。
- 工具调用：函数调用与 MCP 客户端（可置于 0.1 末）。
- 输出：Markdown 降级、长文分片、引用回复、限流排队。
- 管理：所有者指令、群开关、黑白名单、日志。
- 质量：CodeScene 改动集无下降；Codecov patch ≥ 85%。

退出标准：仅装 Node 运行 `lite-cli`（零 npm 安装）完成 QQ 私聊与群 @ 对话；同一内核在 CLI 与 WebUI 行为一致；基准达标；质量门禁全绿。

### 5.4 阶段 2：陪伴式对话（0.2，aurabot 式）

目标：在基础对话之上加入人格、记忆、情绪、主动与接话判定，达到 aurabot V2 的日常对话体验。

模块：`agent-companion`（接话判定、多段、引用、时机）、`persona`、`memory`（sqlite 与 vector）、`mood`、`autotelic` / `proactive`、`filter` / `outbound-filter`、`stickers` / `gallery`（可选）、`chat-tools`、日志场景代称；`market`（市场模块：多源 feed、搜索、安装、更新、回滚、发布）、`mcp-server`（MCP 管理服务：只读工具先行，写工具按策略，stdio 优先）。

能力清单（参照 aurabot V2 的 chat / memory / persona / mood / purpose / autotelic 模块与 dsh-roost 的接话判定、日记、主动回访）：

- 人格：人格定义、场景与群级覆盖、系统提示组装、人格语言与界面语言解耦。
- 记忆：短期上下文与长期记忆（提取、检索、写入）、日记（journal）与回访。
- 情绪与目的：情绪状态、目的驱动。
- 接话判定：群聊中是否回复、何时回复、回复条数、引用对象、@ 对象；忙闲状态与冷却。
- 主动：定时与事件触发的主动发言、回访、主动发送链路。
- 输出风格：多段直发、拟人分片、表情包、引用；内心想法不进入外显消息。
- 上下文压缩与 token 预算。
- 两范式共存：同一实例可按群或会话配置 `agent-command` 或 `agent-companion`（§2.15 多实现）。

退出标准：接话判定与主动链路在模拟环境与真机 QQ 冒烟通过；人格、记忆、情绪生效；与 aurabot V2 核心对话体验对照达标；基准与质量门禁全绿。

### 5.5 阶段 3：dsh-roost 替换线（0.3–0.5）

目标：新框架完整承载 dsh-roost 1.5.2 的现有能力，形成可直接替换的插件形态产品线（`dsh-edition` 组合包），并验证原有功能在新框架均可实现；独立桌面形态在阶段 4 验证。

交付：

- `host-dsh` 外壳、`ui-dsh` 面板贡献、`agent-dsh` 桥（DeepSeek Harness 接入）、`dsh-edition` 组合包。
- 能力映射（以 dsh-roost 1.5.2 源码与面板路由清单为准逐项迁移）：

| dsh-roost 能力域 | 新框架承载 |
|---|---|
| 对话与会话（agent-v1 / v2 会话、重建、turn-request） | `agent-companion` / `agent-dsh` 与 `session-dsh`（一个群对应一个 DSH 会话，与原插件语义一致） |
| 接话判定（V2） | `agent-companion` 判定子能力 |
| 人格（personas） | `persona` 模块与 `persona-pack` 资源 |
| 记忆与日记（journal-bridge、revisit） | `memory` 模块与 `journal` 子模块 |
| 主动与回访（autotelic-revisit） | `autotelic` / `proactive` 模块 |
| 工具与权限（工具门禁、审批、所有者指令） | 内核权限模型与 `tool` 模块 |
| 扩展宿主（song-cover 等扩展、ext-bridge、页面协议） | 扩展模块与面板 slot（可选兼容垫片） |
| 面板（概览、人格、记忆、日记、扩展、日志、设置） | `ui-web`、`ui-dsh` 与 `panel` 模块 |
| 画廊与表情（gallery / stickers） | `gallery` / `stickers` 模块 |
| 多机器人、多会话、场景代称、日志前缀 | 内核多实例与日志模块 |
| 日程、公告、账本、等级角色 | `scheduler`、`ledger`、`roles` 模块 |
| 群管与插件（group-admin 等） | `feature` 模块 |

- 功能对照矩阵：由 dsh-roost 1.5.2 源码与面板路由清单生成 `docs/parity/dsh-roost.json`，每项记录唯一编号、是否必需、原能力、新模块、状态（等价 / 改进 / 差异 / 不做 / 缺失）、验证证据；验收规则：必需项缺行、未验证或标为"不做"均阻断替换；"差异"与"不做"须经明确接受并单列，向用户说明影响。
- 1.5.3 必测回归：将撤回识别、会话重建归属、工具执行校验、分群去重直接列入必测清单（不依赖从 1.5.2 自动生成清单）。
- 差分回归与交互测试：录制 dsh-roost 会话回放对照；能力域交互矩阵（`docs/parity/interactions.json`）全量通过。
- 旧插件过渡态与目标态：过渡期旧 dsh-roost 可继续作为 `agent-dsh` 后端，但须明确接话、会话、定时任务、发送各由谁负责；目标态为卸载旧插件后组合包仍能完成核心场景；若仍依赖旧插件，保留其维护窗口并按桥接版发布。
- 数据迁移：按 §5.6 执行。
- 旧线处置：dsh-roost 1.x 转为功能冻结的长期支持。

退出标准：对照矩阵无缺失项；dsh-roost 用户经迁移工具切换后，QQ 对话、人格、记忆、日记、主动、面板、扩展功能等价；模拟 AI 回归与真机冒烟通过；性能预算达标；质量门禁全绿。

### 5.6 数据迁移设计（v1 → v2 式）

- **迁移器**：`roost migrate --from dsh-roost | qq-bot-roost | aurabot --data <目录> [--dry-run] [--backup] [--verify]`；按 schema 版本拆分迁移步骤，逐步脚本化、可重复执行（幂等）；默认先备份后执行；输出迁移报告（迁移数、跳过数、失败数、差异项）；失败可回滚。
- **兼容模块与迁移转换**：旧来源与旧格式兼容由独立兼容模块（`compat@1`）与版本化迁移步骤承担（§5.14）；内核与官方模块不保留旧格式运行时兼容分支，旧键解析、别名兜底与双格式读取不在运行时出现。
- **流程**：发现数据目录 → 校验版本 → 干跑输出映射与冲突 → 备份 → 事务迁移 → 校验（计数、抽样、引用完整性）→ 报告；`--verify` 可单独执行校验。
- **DSH 数据导出**：DSH 会话与配置由运行在 DSH 内的导出模块（`host-dsh` 侧 `roost migrate-export`）导出为迁移中间格式，不解析 DSH 内部存储结构。
- **映射**：

| 原数据 | 新位置 |
|---|---|
| 机器人配置、凭据、所有者、群设置 | Roost 配置（schema 化，密钥入 secrets） |
| 人格 | `persona-pack` 与 `persona` 配置 |
| 记忆、日记、账本 | `memory`、`journal`、`ledger`（SQLite，带 schema 版本） |
| 会话与上下文 | 会话存储（可选保留或丢弃） |
| 扩展与插件配置 | 对应模块配置（未知字段保留） |
| 定时任务、日程、公告 | `scheduler` |
| 角色与等级 | `roles` / `levels` |
| 画廊、表情与素材 | 资产目录与 `CREDITS`（带许可） |

- **人格隔离与归属映射**：迁移须带人格隔离开关、旧记忆归属策略与逐会话归属映射；仅对已启用隔离的旧实例保留其分区语义；明确由哪一层防止共享的 DSH 会话历史带入其他成员的私有内容；验收以同群两人、同一人两个人格分别预置个人标记，执行切换、压缩、重建、恢复后检查 DSH 最终收到的历史、摘要与工具结果，共享事实仍可见、个人及人格专属标记不串用，且不得修改实际 QQ 发送目标。
- **各产品迁移入口**：
  - Desktop 1.0.0：明确旧宿主（DSH 0.2.3-alpha.3）可运行的导出工具；若新导出模块要求更新宿主，提供旧端可用的只读导出路径或已验证的中间升级路径；验证工作区、插件配置、MCP 凭据引用与配对状态。
  - Android 0.1.0-alpha.9：明确由应用内升级或备份导入承接；分别测试离线待同步数据、加密备份、原配对与凭据无法沿用时的重新授权；不强制手机使用命令行。
  - DSH 插件：锁定宿主与提交，1.5.3 修复项列入 §5.5 必测清单。
- **验收**：以三端各自的真实数据副本执行迁移，校验后新旧功能对照通过；记录迁移耗时与失败率；提供中英双语迁移指南。
- **跨端接管规则**（沿用现有联动流程并补版本复核）：先暂停接收新的自动回复任务与定时任务 → 等待在途回复及写入结束 → 做最后一次增量同步 → 双方核对本次同步范围内的最终数据版本与接管方向 → 原端持久化停止状态并确认 → 目标端才可启用；数据发生变化则重新同步，确认不明时保持待核对，禁止双方自动抢回；临时凭据绑定接管方向与数据版本（参考现有 `memory-link` 实现与对应测试，覆盖过期、数据变化、重复确认与停止失败）；相关测试被跳过不能作为接管验收通过证据。
- **迁移期间写入与发送**：先暂停旧端写入及发送 → 导出带版本快照 → 新目录导入并校验 → 切换；数据库、资产、密钥引用与调度任务按同一批次恢复；切换后产生的新数据须有保留、回补或人工处理方案；旧程序不得读取升级后的数据库。
- **回退核对**：回退恢复升级前快照时，须同时保留可供核对的已执行任务结果与删除记录；旧程序恢复后先暂停自动发送，核对完成再启用；结果不明的任务进入人工核对，不得自动补发；验收检查公告不重发、账本不重复记账、已删除记忆不进入模型输入。
- **双端测试**：以现有双端测试程序（`memory-link-peer.mjs`）为起点，在联动相关 CI 中确认测试实际运行（缺环境变量时跳过须显式标记，跳过的测试不计入接管验收）。
- **验收场景**：原端停止后断网、目标端启动时崩溃、迁移中断后重跑、数据库升级后回退；任何时刻至多一端有权自动回复，账本不重复记账，重启不抢回，无法补收的消息窗口有明确提示。

### 5.7 阶段 4：桌面软件与多形态（0.6–0.7）

`host-desktop`（Tauri 2）、`ui-desktop`、三端安装包与自动更新、`desktop` / `companion` / `creator` 组合包、分发渠道与灰度 / 回滚、`roost build` 本地离线自定义构建。

退出标准：全新机器双击安装五分钟内跑通对话；三端各至少两个分发渠道可用；灰度回滚演练通过；桌面形态与 CLI / WebUI 同内核功能一致。阶段 3 仅验插件形态，独立桌面在阶段 4 验证；阶段 4 同时完成 Desktop 1.0.0 数据目录副本升级与回退演练（含工作区、凭据、MCP 引用、配对状态）。

### 5.8 阶段 5：移动端与自定义构建（0.8–1.0）

`host-android` 独立版（先 APK 直发，再评估商店）、`host-ios` 伴侣端（隧道、推送、远程面板）、在线 Build Service（可选）、`mobile` 组合包。

退出标准：Android 24 小时挂机稳定；iOS 伴侣可连可聊；自定义组合构建产出带签名安装包。移动端为并行轨道，不阻断核心 1.0；Android 24 小时测试须列明设备、休眠（Doze）、网络切换、接管与用户停止后的预期。

### 5.9 阶段 6：1.0 与生态收尾

核心组合包稳定（`lite-cli`、`lite-web`、`desktop`、`companion`、`creator`、`dsh-edition`、`server`；移动端组合包独立验收）、第三方开发者计划、治理制度启用（视外部贡献者规模）、WASM 隔离档评估、旧仓归档与长期支持公告、安全响应演练。

退出标准：旧线用户可平滑切换；至少 1 名外部维护者可独立合并模块请求；完成一次安全事件演练。

### 5.10 基础对话双范式定义

| 维度 | AstrBot 式（`agent-command`） | aurabot 式（`agent-companion`） |
|---|---|---|
| 定位 | 指令与会话式助手 | 人格陪伴式伙伴 |
| 触发 | 指令前缀、@、关键词、私聊、群透传 | 接话判定（是否回、何时回、回几条、引用谁）与主动 |
| 上下文与会话 | 每会话（群 / 私聊）独立历史与窗口裁剪 | 一个群对应一个会话（DSH 形态下即 DSH 会话）；短期上下文、长期记忆、日记、情绪与目的 |
| 人格 | 简单系统提示词 | 人格定义、场景覆盖、关系与情绪 |
| 输出 | 单条或分片、引用 | 多段直发、拟人分片、表情、引用、内心想法不外显 |
| 配置复杂度 | 低（地址、密钥、模型、触发规则） | 中高（人格、记忆、情绪、主动、群级开关） |
| 依赖模块 | 内核、适配器、AI 提供方、存储 | 上述加 `persona`、`memory`、`mood`、`autotelic`、`filter`、`stickers` |
| 适用场景 | 快速接入、群助手、工具型 | AI 伙伴、群聊拟人 |
| 实现方式 | `agent` 模块（L1 可实现） | `agent` 模块（L2 组合） |
| 共存 | 同一实例可按群或会话选择，`services.agent` 配置 | 同左 |

### 5.11 阶段验收总表

| 阶段 | 版本 | 核心交付 | 退出标准摘要 |
|---|---|---|---|
| 阶段 0 | 0.0 | 三项验证（QQ 回显、受支持 DSH 最小接入、Android 核心逻辑 / 存储 / 生命周期）；其余骨架项标注生效阶段 | 三项验证通过并记录环境、样例与失败条件；已生效门禁按阶段执行 |
| 阶段 1 | 0.1 | AstrBot 式基础对话闭环 | QQ 对话跑通，CLI 与 WebUI 一致 |
| 阶段 2 | 0.2 | aurabot 式陪伴对话 | 接话判定、主动、记忆、人格生效 |
| 阶段 3 | 0.3–0.5 | dsh-roost 替换线（`dsh-edition`）与数据迁移 | 对照矩阵无缺失项，迁移验证通过 |
| 阶段 4 | 0.6–0.7 | 桌面软件、多组合包、分发渠道、本地构建 | 安装即用，三端多渠可用 |
| 阶段 5 | 0.8–1.0 | Android 独立版、iOS 伴侣、在线构建（可选） | 移动端稳定，构建可用 |
| 阶段 6 | 1.0 | 生态与治理收尾 | 旧线平滑切换，外部维护者出现 |

> 工期为量级估计，按实际投入浮动；阶段 0 与阶段 1 保持单仓、严控范围。

### 5.12 会话模型与 DSH 形态适配

- **默认会话模型**：以 `platform + botAccount + 会话对象（群 / 频道 / 私聊）` 为键，一个群对应一个会话；会话内保存上下文、人格覆盖、记忆引用、冷却与忙闲状态。具体分割策略（群/线程/成员/私聊作用域）见 §5.14，默认按渠道隔离。
- **会话服务多实现**（§2.15）：
  - `session-builtin`：独立运行（`host-node` / `host-desktop` / `host-android`）时使用，SQLite 持久化，支持会话重建、上下文压缩、归档与导入导出。
  - `session-dsh`：DSH 插件形态（`host-dsh`）下使用，将会话委托给 DSH 原生会话——**一个群对应一个 DSH 会话**，会话重建、turn-request 等语义与原插件（dsh-roost / aurabot）保持一致；`agent-dsh` 直接使用 DSH 会话执行对话。
- **行为一致性**：`dsh-edition` 组合包在 DSH 形态下与原插件逻辑一致（相同会话映射、接话判定与主动行为）；切换至桌面独立形态时由 `session-builtin` 承接，会话数据可经 `roost migrate` 从 DSH 会话导入。
- **配置**：`services.session` 指定实现（存在 `host-dsh` 时自动启用 `session-dsh`）；多机器人各自独立会话空间；群级开关与会话键解耦，不随会话重建丢失。
- **群路由、个人上下文与操作权限三者分离**：
  - 群级路由：一个群对应一个会话（保留 DSH 群聊语义）。
  - 上下文归属：个人历史默认限定到"机器人 + 群 + 成员"三元组，不得以群 ID 作为所有数据的读取条件；群公共事实可共享；Android 现有行为要求同群成员的近期问答分开，新框架必须保持。
  - 记忆可见范围：按归属检索，跨成员引用须显式共享；导入时保留来源端语义，归属不确定的记录先隔离不参与提示词。
  - 操作权限：工具调用按本次发言者与执行时授权重新判断，不沿用会话级缓存权限。
  - 验收：同群甲乙分别预置不同个人上下文标记，经会话重建、换端、备份恢复后，乙的模型输入（含实际提示词、工具检索结果、最终回复）不含甲的标记，甲不含乙的标记，群共享事实仍可用。
- **跨平台身份与统一会话**：渠道会话按 `platform + botAccount + 会话对象` 隔离的默认语义不变；不同平台记忆默认按平台身份独立记录，AI/用户可在确认同一人后关联并随时解除；跨平台身份主体（显式绑定）与可选统一会话见 §5.13。渠道会话仍是统一会话的基础，群 / 频道会话永不跨平台合并。

### 5.13 跨平台身份与统一会话（v1.4）

**目标**：同一实例可作为多平台 AI 中心运行。不同平台的记忆**默认按平台身份独立记录、互不检索**；当有可靠依据确认两个平台身份属于同一人时，身份可经显式证明绑定，记忆可经 AI 或用户关联（关联后跨平台互通，且可随时解除/拆分）。权限与审计只认显式身份绑定，记忆关联不改变权限；渠道会话、群内成员隔离与最小权限不被破坏。

- **两层分离**：
  - **可追责身份层（`identity@1`）**：`PlatformIdentity = (platform, botAccount, senderId)` 为原始事实；`Principal（principalId）` 由平台身份经显式绑定（link）组成；**禁止按昵称、头像、同号、语气等启发式自动合并**。绑定/解绑须本人或所有者显式确认（一次性绑定码、面板确认或外部稳定标识验证），写入审计账本。一个平台身份同一时刻只属于一个主体；冲突时返回错误并列出候选主体，不静默合并。权限、所有者、封禁、审计、导出/删除以本层为准。
  - **记忆关联层（`person@1` / 记忆服务关联能力）**：记忆按来源平台身份独立记录（`origin = {platform, botAccount, senderId, channelId, messageId?}`），不因关联复制、迁移或改写原始条目（追加式、保留来源）。关联是独立于身份绑定的可逆边：未做身份绑定也可把两个平台身份的个人记忆作用域关联或解除（例如用户在两平台给出同一口令、明确声明并经核对、或平台外稳定标识一致）；关联只影响记忆检索与共享范围，不传递任何权限。
- **记忆关联模型（AI 可参与）**：
  - `MemoryLink { id, fromScope, toScope, status: proposed|confirmed|revoked, createdBy: ai|user|owner|system, evidence[], confidence, scopePolicy, createdAt, confirmedAt?, revokedAt? }`；作用域为个人记忆作用域（平台身份或已绑定主体）。边可设共享范围：默认仅共享长期事实/偏好等个人记忆，短期对话、日记与敏感类别默认不共享，可按类别开关。
  - **AI 确认“同一人”的判定依据**：① 两个平台给出相同一次性口令/确认流程（最可靠）；② 用户在会话中明确声明，且与已有事实一致或提交可核验证据；③ 平台外稳定标识（OIDC `sub`、同邮箱/手机哈希、同平台 `alt` 稳定 ID 等）一致；④ 用户或所有者在面板确认。AI 仅在 ①–④ 之一成立且用户未反对时可直接建立 `confirmed` 关联；仅凭昵称、说话风格、时间巧合等推断只能创建 `proposed` 候选（进入隔离区，不参与检索合并），需用户确认后才转为 `confirmed`。实例配置 `memory.autoLink`：`ai-confirm`（默认，AI 可按上述依据确认个人非敏感关联并通知本人）、`propose-only`（只提议）、`off`（完全手动）。
  - **AI 工具与审计**：提供 `list_memory_links` / `link_memories` / `unlink_memories`（含 `evidence`、`scopePolicy`、`linkId`）等工具；每次创建/确认/解除/拆分记录执行者（`ai`/`user`/`owner`）、证据、时间与旧值快照；AI 不得关联他人与主人、不得将自身作为人类主体；普通成员无权对他人执行关联。
  - **关联效果**：检索默认只查当前入口平台身份的个人记忆；存在 `confirmed` 关联时按 `scopePolicy` 合并关联作用域检索，命中项标注来源平台、证据与置信度；冲突内容并存交模型判断，不静默覆盖。群公共记忆不随个人关联跨平台合并。
- **解除与拆分（必须可逆）**：
  - `unlink_memories(linkId)` 立即停止关联检索与共享；两边原始记忆保持完整、归属不变；未消费的 `proposed` 候选作废；保留“曾关联”的审计记录但不进入提示词与检索。
  - 误合并可拆分/回滚：原始条目从未被合并改写，只需撤销关联边并按快照恢复关联状态；解除/拆分可由 AI（经工具，记审计）或用户/主人发起。解除不改变身份绑定本身；身份解绑时按策略提示是否同时解除相关记忆关联（默认保留记忆关联，除非用户选择解除）。
- **身份与统一会话**：
  - 渠道会话（§5.12：`platform + botAccount + 会话对象`）保持一等公民与默认行为；`services.session.unified` 默认关闭，启用后以已确认身份绑定与已确认记忆关联为基础提供统一会话视图（映射/聚合层，不改写渠道会话 ID）；**群 / 频道会话永不跨平台合并**；群内个人上下文仍按「机器人 + 群 + 成员」三元组经主体映射，保持 §5.12 同群成员隔离。
  - 每段上下文记录来源 `(platform, botAccount, channel, senderId)` 与回合顺序；回复默认只发回发起入口，**不跨平台广播**；主动消息、定时任务与转述必须显式指定目标平台账号与会话；同一主体多入口并发按主体/会话串行排队，来源平台不可用时回合失败可重试，不改投其他平台。
- **记忆归属与可见性**：
  - 记忆条目标注归属：个人（`principalId` 或独立平台身份 `scopeId`，保留 `origin`）、群公共（`botAccount + channel`）、隔离/未知；未绑定、未确认关联或归属不确定的记录只参与当前渠道会话，不进入统一上下文；导入/迁移保留来源语义，不确定记录继续隔离。
  - 跨平台检索须存在 `confirmed` 关联且 `scopePolicy` 允许；个人敏感类别默认隔离；群公共事实按群范围检索；导出与删除可按平台身份或主体执行，覆盖关联索引。
- **权限与安全**：
  - 身份绑定与记忆关联均不传递权限：操作权限按当前发言平台身份与执行时授权逐次判定（§5.12）；黑名单、封禁、限流可作用于平台身份或主体，作用域显式标注；关联/解除不影响身份绑定与权限。
  - 绑定、解绑、关联、解除、共享范围变更与跨平台记忆授权均记审计并可在面板查看/撤销。
- **接口与配置（多实现，§2.15）**：
  - `@roost/sdk`：`identity@1`（可追责身份：`resolve` / `link` / `unlink` / `listLinks`，`alt` 稳定别名找回）与 `person@1`（记忆关联：`listLinks` / `proposeLink` / `confirmLink` / `revokeLink` / `retrieve`）；`Message`、会话元数据与记忆条目增可选字段 `principalId`、`origin`、`scopeId`（缺省时行为与当前渠道会话/单平台独立记忆完全一致，向后兼容）。
  - 可选实现：`identity-registry`（默认，确定性绑定；语义沿用旧线 Aurabot I1/I4：不透明 PersonId、`(platform, account, alt)` 表、一次性口令、冲突保留上报、merge/split 成组备份回滚）；`identity-federated`（OIDC/Matrix 等外部稳定 ID 自动识别）；`memory-link`（默认 `person@1` 实现：AI 可关联/解除的记忆关联模型，证据+置信+有效期，解除不删原始记忆）；`person-graph`（可选时序记忆图，借鉴 Graphiti/Honcho：实体解析、事实有效时间、episode 来源）；`identity-none`（仅渠道会话、禁跨平台，默认隐私档）。
  - 配置：`services.identity`、`services.person`、`services.session.unified`（默认 `false`）、`services.session.crossPlatformMemory`（默认 `false`）、`memory.autoLink`（默认 `ai-confirm`）；命令目录（`docs/commands.json`）收录 `roost identity link|unlink|list`、`roost memory link|unlink|list` 与面板动作，`roost audit --tests` 要求对应沙箱场景覆盖。
- **生效阶段**：
  - 0.1：不启用；仅渠道会话与单平台独立记忆（schema 预留 `origin`/`scopeId`）。
  - 0.2：`memory` 按平台独立记录并带 `origin`；`person@1` 关联边模型（`proposed/confirmed/revoked`）、AI 工具与来源/置信标注到位；`identity@1` 契约与测试先行。
  - 0.3–0.6：多平台适配器、`identity-federated`、`person-graph` 与统一会话；1.0 前稳定契约。
- **验收**：
  - 默认：平台 A 说的个人记忆在平台 B 默认检索不到（独立记录）。
  - AI 关联：A/B 给出相同口令或用户明确声明并经核验后，AI 通过工具建立 `confirmed` 关联，B 能检索到 A 的记忆且标注来源；仅凭昵称/风格推断只生成 `proposed` 候选，不参与检索。
  - 解除/拆分：`unlink_memories` 后立即不再互通，两边记忆与来源完整保留、审计可查；误合并可拆分回原状。
  - 权限与隔离：关联/绑定不提升工具/所有者权限；同群甲乙（含换端、备份恢复、导入）互不泄漏；群/频道会话不跨平台合并；回复只回来源入口。
- **失败条件**：无可靠依据不建立 `confirmed` 关联（仅 `proposed`）；无法确认归属按未绑定处理并降级为当前渠道会话；关联/解除/拆分失败保持旧状态、可重试并保留快照；AI 关联工具越权或证据不足时拒绝并记审计；关联数据缺失时退回平台独立记忆，不报错丢失。

### 5.14 会话作用域与分割策略（v1.5）

**目标**：不同聊天之间（群与群、群与私聊、同群成员、线程/话题、不同平台私聊、多机器人账户）如何隔离或共享，做成可配置的会话作用域策略；运行时使用干净的新作用域模型，不为旧格式保留兼容分支；多平台、多来源与多数据格式的兼容由独立兼容模块与迁移转换程序承担。

- **分割维度（主流做法均支持，可组合）**：
  - 容器：`per-chat`（默认；群、频道、私聊各自独立，群之间默认永不合并）／`per-thread`（线程、话题、论坛主题独立；`threadInherit` 为 `none|summary|full`，默认 `none` 或 `summary`，不默认全量继承父历史）／`per-guild`（同频道按工作区聚合，可再按子频道细化）／`linked-channels`（管理员显式把多个频道/群关联到同一作用域，默认关闭）。
  - 群内成员：`group-shared`（全群一条上下文）／`per-member`（群内成员各自独立上下文）／`hybrid`（推荐默认：群公共时间线共享，成员个人上下文与记忆私有，按「机器人 + 群 + 成员」隔离）。
  - 私聊 `dmScope`：`per-channel-peer`（默认，多用户安全）／`per-account-channel-peer`（多机器人账户）／`per-peer`（按人合并，跨平台需已确认身份关联或绑定）／`main`（所有私聊汇入主人主会话，仅单人实例可用；多用户开放时禁止或强警告）。
  - 跨聊天按人共享（`per-user-cross-chat`）：同一人的不同群/私聊共享上下文或记忆，必须显式开启；群公共会话不因个人关联跨群合并。
  - 记忆作用域与会话作用域分离：`memoryScope` 可选 `session`／`member`／`member-platform`／`group`／`global`（`global` 仅主人或单人）；例如群对话共享而个人记忆隔离。
  - 配置优先级沿用 §2.15「会话覆盖 > 群配置 > 实例/主体默认」；`services.session.scope` 声明策略，`services.session.*` 与 `memory.scopeMode` 分开配置。
  - 安全默认：多用户私聊 `per-channel-peer`；群默认 `per-chat + hybrid`；`main`、`global`、`linked-channels`、`full` 历史继承必须显式开启并提示风险。
- **干净模型**：
  - 入站规范化为 `ChatRef { platform, botAccount, container: { kind: dm|group|channel|thread, id, parentId? }, threadId? }` 与 `ActorRef { platform, botAccount, senderId }`（经 `identity@1` 可选解析 `principalId`）。
  - `ScopePolicy` 纯函数由 `ChatRef`、`ActorRef` 与策略生成不透明 `scopeId`（新命名空间，不解析、不复用旧 `chatId`/`sessionKey` 字符串模板）；会话存储只存 `scopeId → { conversationId, backendRef }`；`memoryScope` 独立计算。
  - 每轮记录来源 `(platform, botAccount, channel, thread, senderId)`；回复只回到来源入口/线程；同一 `scopeId` 串行，不同作用域可并行；主动消息与定时任务必须显式指定目标作用域。
  - 生命周期：`resetByType`（direct／group／thread：`daily`／`idle`／手动／`/new`）；`/new` 只清当前作用域；`scopeId` 稳定、`conversationId` 可轮换；策略切换只对新作用域或显式「开新会话」生效，不改写既有历史；延续旧话题用摘要桥（`summary`），不默认 fork 全量父历史。
- **DSH 形态适配（`session-dsh`）**：
  - `session-dsh` 作为会话后端消费 `scopeId`：`scopeId → DSH 会话` 映射（不透明 ID，新格式）；DSH 负责上下文压缩、重建与 turn-request，Roost 负责作用域解析与记忆归属。
  - `dsh-edition` 默认策略对齐 dsh-roost 的用户可见行为（群、频道、频道私信、私聊的隔离与按人设/按人切换），由迁移转换程序一次性生成新 `scopeId` 映射，运行时不再解析旧键；可选 `hybrid` 以「群公共 DSH 会话 + 成员私有记忆层」保持一个群一个 DSH 会话；`per-member` 群内独立会话、`dmScope per-peer` 跨平台私聊共享、`linked-channels` 等按策略映射到独立或共享 DSH 会话，均显式开启。
  - 切换作用域模式不 fork 或改写既有 DSH 会话历史；旧 DSH 会话只读保留至用户确认清理。
- **不为旧格式保留运行时兼容**：
  - 内核与官方模块不内置旧 `sessionKey`/`chatId` 解析、旧别名兜底、双格式读取或启动时隐式迁移；旧键只出现在迁移工具输入与迁移元数据（`legacyKey → scopeId` 映射供审计与回滚），不进入运行时模型。
  - dsh-roost 兼容以行为回归用例保证（会话映射规则、按人设切换、按发言者判权、记忆归属、会话重建与 turn-request 等），不以旧存储格式兼容。
- **迁移转换程序**：
  - `roost migrate <source> --from <导出/数据目录> [--dry-run] [--apply] [--verify]`：离线、只读源数据、按来源与格式版本拆分迁移步骤、可断点续跑、幂等、执行前快照、失败回滚；`--dry-run` 输出映射、冲突与隔离清单；报告含转换数、跳过数、隔离数、失败数与 `legacyKey → scopeId` 映射文件。
  - 转换内容：旧会话键 → `ChatRef` + 策略 → 新 `scopeId`；旧身份/账号/别名 → 平台身份 `(platform, botAccount, senderId)` 与可确定的稳定别名（`alt`）；无法确认归属的记录进入隔离区，不猜测；人格、`overrides`、按人配置与旧记忆转为新配置与带 `origin` 的记忆；DSH 会话经 DSH 导出接口导入新会话后端（继续 DSH 则新建新 DSH 会话，转独立形态则导入 `session-builtin`）；旧端数据只读保留并设回退期。
- **多平台、多来源、多数据格式兼容（通过模块单独兼容）**：
  - 兼容能力做成可独立安装的兼容模块与迁移步骤插件，核心不含来源特例。兼容模块声明 `compat@1` 元数据（来源产品、数据格式版本、适用平台、迁移步骤、只读导出与校验接口），可独立版本化、测试、授权与卸载。
  - 覆盖范围：平台协议（`adapter-*`，含 QQ 官方、Satori 及其他平台适配器）、旧线产品数据（`compat-dsh-roost`、`compat-qq-bot-roost`、`compat-aurabot`、`compat-roost-desktop`、`compat-roost-android` 等）、导入导出格式（`import-*`/`export-*`，会话、记忆、配置与账本）；第三方可按同一接口提供兼容模块。
  - 数据格式兼容承诺：迁移中间格式与导入导出 schema 带版本号，读取保持向前兼容，通过迁移步骤串联升级；不支持的或有损字段列入迁移报告并隔离，不静默丢弃；兼容层不得把旧字段语义泄漏进内核模型。
  - 多来源兼容矩阵：每个产品/格式至少一条迁移用例与一条行为对照用例；兼容模块安装或卸载不改变内核与官方模块行为。
- **生效阶段**：
  - 0.1：`per-chat` 群/私聊 + `session-builtin` + `dmScope per-channel-peer`；策略字段与 `scopeId` 模型一次定型。
  - 0.2：`per-member`／`hybrid`、记忆作用域、`resetByType`、摘要桥；`compat@1` 兼容模块接口与迁移器骨架。
  - 0.3–0.5：`session-dsh` 全策略映射、`compat-dsh-roost` 迁移转换程序、dsh-roost 1.5.2/1.5.3 行为对照用例。
  - 0.6–1.0：桌面/移动多端；旧线数据（qq-bot-roost、aurabot、Roost-Desktop、Roost-apk 等）与导入导出格式的兼容模块；1.0 前稳定 `scopeId`、迁移与 `compat@1` 接口。
- **验收**：
  - 模式样例：群 A 与群 B 不串；同群甲乙在 `group-shared`/`per-member`/`hybrid` 下行为符合策略且 `hybrid` 下群公共事实可见、个人标记不泄露；私聊多用户互不泄漏；`dmScope per-peer` 仅在身份确认后让同一人跨平台私聊共享；线程继承 `none`/`summary`/`full` 正确；`linked-channels` 默认关闭；`main` 在多用户实例被拒绝或强警告。
  - 会话与记忆解耦：群对话共享但个人记忆隔离；解除关联/绑定后不再共享；§5.12 隔离验收仍成立。
  - 迁移：dsh-roost 样例数据经迁移后行为对照通过，旧键只存在于迁移元数据，运行时代码不含旧键解析；迁移失败可回滚且目标未被改写。
  - 兼容模块：安装或卸载 `compat-*` 不改变核心行为；多来源、多格式各有一条迁移与校验用例。
- **失败条件**：无法解析的旧数据进入隔离清单而非猜测；迁移校验失败不修改目标；策略切换失败保持旧作用域与旧历史；`scopeId` 冲突或策略缺失时报错并列出候选，不静默落到全局会话；兼容模块缺失时旧来源数据仅只读可见、不可写。

## 6. 工程治理

### 6.1 仓库与版本

- 仓库：当前为单仓 `roost-qq/roost`，全部包位于 `packages/*`，内核包名 `@roost/kernel`；多仓拆分（`roost-modules` 官方功能模块与市场索引、`roost-mobile`（`host-android`、`host-ios`）、`roost-distros`（组合包清单）、`roost-site`（文档与下载））为远期目标态，拆分前均在单仓内以目录边界治理。
- 版本：核心 0.x 允许破坏性变更并附迁移说明；内核 API 版本与产品版本独立（当前全部模块声明 `engines.kernel: "^0.1.0"`，内核 API 版本独立于产品 0.x 演进）；模块声明 `engines.kernel` 兼容范围与清单 schema 版本 `api: 1`；1.0 后服务契约按 `service@major` 演进。
- 许可：核心、官方模块与 SDK 为 MPL-2.0；旧线保持 AGPL-3.0-only；第三方模块许可自选（含专有，标 `non-oss`）。

### 6.2 质量门禁

`must`（阻塞，按生效阶段执行；下述各项中尚未落地者在 §2.21 标为规划目标态）：L1 零依赖、清单 Schema、类型检查、单元与契约测试、场景测试与组合矩阵抽样、`roost audit --tests`、`check:gen`、许可审计、`roost api-check`、单文件行数、`check:module-size`（模块规模预算）、pack 清单 Schema 校验、双语文档配对、`check:docs`（front-matter、链接与锚点、禁词痕迹、版本术语与徽章、索引一致；Mermaid 与 `related` 一致性为目标态）、CodeScene 改动集无 CodeHealth 下降、Codecov patch ≥ 85% 且 project 不下降、缺陷修复含回归测试与复盘条目（`roost audit --postmortem`）。
`should`（告警，`--strict` 阻塞）：基准测试（PR 看趋势告警，候选发布在固定机器、负载与模块集上复测并阻断）、夜间全量、兼容矩阵、语言键全量、`roost deps autoremove` 孤儿清理演练（`--dry-run` 报告）。
0.x 阶段仅将 `must` 设为必过。阶段 0 仅以三项验证与已生效门禁为退出条件；未到生效阶段的设施不阻断原型验收。

### 6.3 运作制度（完整版，1.0 后启用）

- **角色与权限阶梯**：贡献者 → triager → 模块 co-maintainer → 模块 maintainer（CODEOWNERS 内可合）→ 核心维护者 → 发布经理（合并发布请求）；每季度复核活跃度；强制双因素认证。
- **提案流程**：影响契约、权限、许可或市场规则的变更须提交 `docs/rfcs/NNNN-title.md`（动机、设计、兼容性、迁移、未决问题；状态 draft → discussion（7 天）→ accepted → implemented → released）。
- **发布通道**：snapshot 每日自动构建；stable 每 6 周一个次版本（按需补丁）；lts 每 4 个次版本切一个，支持 12 个月（安全与严重缺陷回移）；模块通道 edge → stable，市场默认 stable 可切 edge；发布请求由发布经理合并。
- **安全响应**：`SECURITY.md` 私密报告通道；24 小时内确认，48 小时内首次实质响应，72 小时内初评；修复后分配 CVE、发布公告与受影响版本表；`roost yank <module@version>` 市场下架加客户端黑名单；长期支持通道安全回移。
- **质量分级与审核**：community（自动扫描与签名）→ verified（人工审权限与代码、测试覆盖、双语文档）→ official（官方维护、质量达到 gold 以上、默认组合包候选）→ core（随内核发布，L1）；市场卡片展示等级、权限、平台与兼容内核版本。
- **模块生命周期**：proposed → community → verified → official → deprecated（两个次版本警告）→ orphaned（维护者失联，公开认领）→ removed（名称保留 12 个月不复用）。
- **社区运营**：文档站接受直接修订；论坛与 Discussions 分区（公告、求助、模块发布、开发、提案）；每月社区更新（变更摘要、新模块、贡献者致谢）；社区 feed 展示区。
- **供应链基线**：官方产物由官方 CI 构建并附签名、来源证明与 SBOM；Actions 全部 SHA 固定；工作流安全扫描；敏感路径 CODEOWNERS；新依赖冷却 72 小时；OpenSSF Scorecard 跟踪。

### 6.4 小团队精简模式（0.x 默认执行）

| 制度 | 当前执行（0.x） | 预留启用（有外部贡献者或 1.0 后） |
|---|---|---|
| 角色 | 维护者与贡献者；CODEOWNERS 先仅列维护者 | triager、模块 co-maintainer、发布经理、季度活跃考核 |
| 提案 | 契约、权限、许可变更以一页设计说明或合并请求说明提交，维护者决定 | 正式提案流程（7 天讨论期、状态机） |
| 质量分级 | 两档：official 与 community（自动扫描加签名） | verified 与 core 细分、规则阻断 |
| 审核 | 新模块人工审加自动扫描；更新自动扫描加抽检 | 公开审核队列、审核记录页、分级审核 |
| 质量门禁 | 仅 `must` 阻塞 | `should` 全量阻断、夜间任务、兼容矩阵 |
| 发布 | snapshot 每日，stable 按需（约 2–4 周）；发布请求由维护者合并 | 固定 6 周节奏、长期支持通道、发布经理 |
| 社区 | Discussions、文档站、贡献者名单 | 论坛分区、社区例会、社区 feed 展示区、赞助与资金 |
| 安全 | `SECURITY.md`、私密报告、及时修复公告 | CVE 编号流程、熔断演练、长期支持回移团队 |

## 7. 风险与对策

| 风险 | 对策 |
|---|---|
| 范围膨胀（5 系统 × 多外壳 × 多模块） | 内核只写一次；外壳保持轻薄（宿主接口、打包、安装）；形态由组合包表达；移动端后置 |
| 契约反复 | P0 冻结 v0 契约；以真实模块验证；0.9 前变更须附迁移说明；1.0-rc 后冻结 |
| 分层依赖被破坏 | `must` 门禁：L1 包依赖为空、禁止第三方导入；`node:*` 导入按 L1 白名单（`host-node` 与 `cli` 全量、`depot` 仅 `node:crypto`、`ui-cli` 仅 `node:fs`/`node:path`、`ui-web` 仅 `node:http`/`node:fs`/`node:path`/`node:url`/`node:os`）；新增 L1 依赖须修订架构决策记录 |
| Node 版本门槛 | 明确 Node ≥ 24（LTS）硬门槛；启动检查并给出可读提示；低于 24 不支持（旧线 JSON 存储降级不适用于新线） |
| 生态开放与安全冲突 | 三档隔离、细粒度权限、签名、审核、权限撤销即时生效；移动端无 `spawn` |
| 性能回归 | 预算纳入 CI 基准；重负载下放 worker 或独立进程；模块声明内存预算 |
| 兼容矩阵维护成本 | 仅承诺最近三个次版本；自动运行；废弃前置两个次版本 |
| 开箱即用的代价（包体、构建矩阵、更新） | 外壳按平台预构建；依赖运行时自动补装；程序与数据目录分离；包体不设上限 |
| 移动端运行时不确定 | P0 先行 `host-android` 验证；宿主接口面保持最小；引擎选型以实测为准 |
| 商店合规 | 桌面与 Android 先直发；iOS 商店版仅带内置模块；模块签名、权限展示与审核 |
| 双线维护负担 | 旧线功能冻结；新功能仅进新线；旧线经 `agent-dsh` 为新线供能 |
| 技术债复发 | 历史问题逐条转为 CI 规则：配置 schema 化、单文件行数上限、禁止模块读取环境与全局状态、内核不得导入界面 |
| 上游许可变更或不兼容 | `upstreams.json` 固定提交并每次次版本复核；换许可不自动升级；GPL / LGPL 仅走进程边界 |
| DSH 接口或内置运行时变动 | `agent-dsh` / `host-dsh` 固定 DSH 版本并做契约测试与兼容层；启动时核对 DSH 自带 Node 版本（须 ≥ 24），不满足时提示并降级 |
| `node:sqlite` 实验性 API 变动 | 存储抽象隔离；`storage-sqlite` 保留 `better-sqlite3` 作为 L2 可选后端；数据层契约测试覆盖两种后端 |
| 密钥或用户数据泄露 | 密钥入系统钥匙串；日志脱敏；遥测默认关闭；导出与备份加密；权限最小化与审计 |
| 署名遗漏或错误署名 | SPDX 头、`CREDITS.json`、`gen:notices` 自动生成与许可审计门禁；资产缺许可不得上架 |
| 模块许可兼容边界 | 按"许可 × 隔离档"矩阵自动校验；仅无许可禁止；GPL / AGPL 模块安装提示整体义务；市场展示许可与源码链接 |
| MPL 文件级 copyleft 被绕过（重写替代文件） | 商标、官方市场签名、官方发行版与生态锁定；核心与官方模块文件改动必须开源；许可审计检查 `sourceUrl` |
| 分发渠道多导致版本不一致 | 同一发布 Action 从同一产物派生所有渠道；发布清单自动核对各渠道版本一致 |
| 双语与文档漂移 | 双语文档门禁、术语表唯一译法、合并请求清单、机器翻译校对 |
| 外部贡献质量参差 | 契约测试、审核、维护者 48 小时内首次响应（PR 一般响应；安全报告按 §6.3 时限：24 小时确认、72 小时初评）、入门任务带练；格式由工具保证 |
| 单兵带宽 | P0 与 P1 单仓小步；先以 `lite-cli` 纵向打通（QQ 与 AI）再横向扩展界面与组合包 |

## 8. 待定事项

| 编号 | 事项 | 建议方案 | 决策阶段 |
|---|---|---|---|
| T-01 | 桌面外壳选型 | Tauri 2（轻量、内存占用低；需持续验证 Linux WebView 差异） | P0 |
| T-02 | 内核容器实现 | 自研薄容器（约 1–2 千行，语义对齐可逆副作用、依赖注入与 Fiber 状态机） | P0 |
| T-03 | 第三方模块隔离政策 | 0.x 仅运行受信任代码；不受信任插件 1.x 起启用（需系统级隔离）；worker 仅作崩溃与资源隔离，不作安全边界 | P0 |
| T-04 | 移动端定位 | Android 独立运行；iOS 为伴侣端加前台实验 | P0 |
| T-05 | 旧线处置 | 功能冻结长期支持 | P0 |
| T-06 | 契约基线 | 泛化 aurabot API 3 的模块模型 | P0 |
| T-07 | 文档许可 | CC-BY-SA-4.0 | P1 |
| T-08 | P0 首个验证项 | `host-android` 运行时可行性验证 | P0 |
| T-09 | Depot npm 类解析 | 纯内置解析器（保持 L1 零依赖） | P1 |
| T-10 | WASM 隔离档 | v2 评估 | P4 |
| T-11 | 文档双语组织 | 配对文件 `foo.md` 与 `foo.en.md` | P0 |
| T-12 | 贡献者协议 | DCO（轻量；若保留未来变更许可的灵活性则需 CLA） | P1 |
| T-13 | 生成物提交策略 | Action 自动提交到合并请求分支并标注 | P0 |
| T-14 | 翻译自动化 | 机器草稿自动开请求加维护者校对 | P1 |
| T-15 | 发布节奏 | 次版本 6 周；长期支持每 4 个次版本、支持 12 个月 | P2 |
| T-16 | 社区 feed 默认信任 | 默认不信任，需 `roost trust` 显式信任 | P2 |
| T-17 | 模块质量分级 | 四级 community / verified / official / core（0.x 按两档执行） | P2 |
| T-18 | 复用优先级 | wrap → adopt → fork → rewrite | P0 |
| T-19 | L2 官方模块是否允许 GPL-3.0-or-later 代码 | 默认禁止，仅进程边界 | P1 |
| T-20 | 分发渠道优先级 | 先 GitHub Releases、winget、scoop、brew tap、apt、rpm、Docker，再 Flatpak、Snap | P3 |
| T-21 | 文档站选型 | VitePress（轻量、国际化原生支持） | P1 |
| T-22 | 审核公开化 | 0.x 内部记录，1.0 后公开审核页 | P4 |
| T-23 | 前端技术基线 | React + TypeScript + Vite + TanStack Query（设计令牌为源） | P1 |

> 0.x 阶段未决事项默认按建议方案执行，不阻塞 P0；相关字段与接口均已预留，后续调整不影响既有模块。

## 9. 已定事项

| 编号 | 事项 | 结论 |
|---|---|---|
| D-01 | 产品名 | Roost；仓库前缀 `roost-*` |
| D-02 | 硬性要求 | 高度自定义、可维护性好、生态开放、兼容性强、优化好、AI 友好、中英双语、开发者友好、自动化、可扩展留冗余（共十条） |
| D-03 | 主许可 | 新线核心、官方模块与 SDK 采用 MPL-2.0；旧线保持 AGPL-3.0-only |
| D-04 | 模块许可 | 模块自选许可（含专有与闭源）；专有模块允许上架，标 `non-oss` 并需显式信任 |
| D-05 | 核心语言与运行时 | TypeScript（strict）+ Node ≥ 24（LTS）；热点以 Rust / WASM / 独立进程外挂 |
| D-06 | 运作模式 | 0.x 采用小团队精简模式，完整治理制度预留接口，达到条件后启用 |
| D-07 | 文档规范 | 全部项目文档正式化、书面化，不保留对话过程痕迹 |
| D-08 | 质量工具 | 引入 CodeScene（代码健康与改动集门禁）与 Codecov（覆盖率与 PR 检查）控制核心代码质量 |
| D-09 | 实施路线 | 先完成基础功能与两种基础对话范式（AstrBot 式、aurabot 式），再以 dsh-roost 替换线验证框架承载能力，之后再做变化与扩展 |
| D-10 | 测试体系 | 分层测试（单元、契约、场景目录、组合矩阵与交互、属性、故障注入、差分回放、模型评测、界面、性能、变异）；功能完成必须附带场景测试与交互测试，组合冲突可见 |
| D-11 | 问题闭环与自我迭代 | 所有问题走"现象、根因、举一反三、机制修复、固化防复发、验证、度量"闭环；规则库与门禁同源、复发检测、月度健康报告、AI 四件套贡献、按版本回顾迭代 |
| D-12 | 隐私与数据治理 | 数据最小化与保留策略、用户数据导出与删除、日志脱敏、遥测默认关闭、密钥入系统钥匙串、第三方与模型数据边界、合规文档双语 |
| D-13 | 市场与 MCP | 市场为模块（`market`，多源 feed、安装更新回滚、发布），MCP 管理服务为模块（`mcp-server`，工具分级与策略、stdio 优先、审计），均不内建于内核 |
| D-14 | 评审修订（v1.1） | 三端分别验收；0.x 只跑受信任代码；MCP 默认仅脱敏状态 / 版本 / 模块清单；TS 以发布 JS 产物验收；Depot 按消费方约束解析、同内容去重；群路由、个人上下文与操作权限分离；跨端接管与迁移失败规则 |
| D-15 | 模块粒度与功能包（v1.3） | 模块三级规模预算（单文件 300 / 内核核心 400 / 硬顶 800，单函数 50 行与复杂度上限，单模块总行数与导出数预算）与 `check:module-size` 门禁；功能包（pack）为纯清单（只引用已发布模块与版本范围，不内嵌代码），与 Flavor 正交；Depot 区分显式安装与依赖引入，提供 `why` / `autoremove` / `pin` / `cleanup`；服务支持多实例与按范围覆盖；manifest 增 `budget` / `quality` / `configFlow` / `connectivity` 元数据 |
| D-16 | 跨平台身份与统一会话（v1.4） | 两层分离：可追责身份（`identity@1`，平台身份经显式证明绑定为 `principalId`，禁昵称/头像/同号/风格启发式合并，权限/审计只认此层）与记忆关联层（`person@1`，记忆按平台来源独立记录并保留 `origin`，AI 或用户确认同一人（同口令/明确声明核验/外部稳定标识/面板确认）后可建立 `confirmed` 关联，证据不足仅 `proposed` 隔离；`unlink` 立即停止互通、两边原始记忆保留、误合并可拆分回滚）；群/频道会话永不跨平台合并，统一会话默认关闭；回复只回来源入口、主动消息必须指定目标；关联/绑定均不传递权限；0.1 不启用，0.2 上 `person@1` 与 AI 工具，0.3–0.6 多平台/联邦/时序图实现 |
| D-17 | 会话作用域与兼容模块（v1.5） | 会话按可配置作用域策略分割：容器（`per-chat` 默认/`per-thread`/`per-guild`/`linked-channels`）、群内成员（`group-shared`/`per-member`/`hybrid` 推荐默认）、私聊 `dmScope`（`per-channel-peer` 默认/`per-account-channel-peer`/`per-peer`/`main` 仅单人）及独立记忆作用域；`scopeId` 为不透明新命名空间，不复用旧 `chatId`/`sessionKey`，安全默认防多用户泄漏；DSH 形态由 `session-dsh` 消费 `scopeId`，`dsh-edition` 默认对齐用户可见行为；运行时不保留旧格式兼容分支，旧数据经 `roost migrate` 离线转换（干跑/幂等/快照/回滚/报告），兼容性由行为回归用例保证；多平台、多来源、多数据格式兼容以独立 `compat@1`/`adapter-*`/`import-*`/`export-*` 模块实现，核心不含来源特例 |
| D-18 | 定位升级与输入/输出扩展面（v1.6） | 定位升级为模块化、多平台、多模态智能体运行时（对话为一类场景，不限于聊天）；平台中立的输入/输出扩展面——多模态输入（语音/图像/文件/传感器/事件）经 Input Envelope 标准化，输出端（文本/语音/图像/动作/设备/Webhook）经 Output Intent/Output Sink 结构化投递，配能力协商与降级点，为后续平台/模态/输出端演进预留契约（演进预留），不预先堆实现；提示词与配置可见可调，约定最小有效提示与来源上下文；0.1 以聊天闭环纵向验证整条内核链路，后续方向按扩展面逐步接入 |
