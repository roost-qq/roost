---
id: ADR-0009
title: ADR-0009 原生多平台核心（Rust）迁移方向与 TS 阶段收尾
lang: zh-CN
type: adr
status: active
updated: 2027-01-02
tags: [adr, architecture, rust, native, migration, runtime]
summary: 决定 Roost 以 Rust 原生单二进制核心作为长期实现，TS 仅保留 WebUI 前端、dshroost 桥接插件与过渡/参考资产；冻结 050–058 的 TS 功能线，先以限时 spike 与 Go/No-Go 门禁验证再分阶段迁移，现有测试/场景/约定作为语言无关验收规范。
related: [ADR-0009-EN, ADR-0008, ADR-0007, CONV-RUNTIME, CONV-OBSERVABILITY]
---

# ADR-0009 原生多平台核心（Rust）迁移方向与 TS 阶段收尾

## 背景

Roost 当前以 TypeScript 实现内核、运行时、存储、适配器与智能体链路，并坚持“运行时零 npm 依赖、只用 Node 内置/Web 标准”。这带来三项结构性限制：

1. **运行时依赖**：核心运行仍需要 Node ≥ 24（Android 宿主使用 QuickJS-ng，DSH 宿主使用宿主 Node，零安装产物仍需已装 Node），并非真正无外部运行时的原生程序。
2. **宿主绑定**：若以 DSH 插件作为唯一装配形态，产品生命周期会被宿主绑定；但 DSH 只是多平台中的一个宿主适配。
3. **迁移窗口**：项目处于 0.x 启动期，尚无真实用户数据与线上兼容包袱；后续阶段（SDK 分包、回合作用域、intents/receipts、工具/媒体/下载等）尚未按 TS 实现，越晚迁移代价越高。

同时，TS 阶段已沉淀大量与语言无关的语义资产：内核两阶段发布与代际（ADR-0008）、附件引用生命周期、消息归档与 FTS 降级、文件引用与隐私令牌、QQ 消息/Markdown/表情规则、脱敏与有界取消约定、1,346 条测试与 13 个场景。

## 决策

1. **长期核心采用 Rust 原生单二进制实现**：内核、运行时装配、存储/归档/文件引用、智能体链路、平台适配与协议实现均以 Rust 为核心实现；目标平台优先 Windows/Linux/macOS（Android 作为独立阶段评估），运行时不依赖 Node/JS 引擎。
2. **“零依赖”口径**：指无外部运行时与包管理器依赖的自包含可执行产物；允许使用版本固定、许可证可审计的第三方 crate（如异步运行时、TLS/HTTP、嵌入 SQLite/FTS5、JSON、图像校验等），并维护依赖清单与审计门禁。
3. **TS 保留边界**：WebUI 前端（浏览器 TS/HTML/CSS）、`dshroost` 桥接插件（DSH 宿主侧 TS）、类型生成与过渡期测试/工具脚本保留 TypeScript；**不再新增 TS 功能模块**，原 TS 阶段 050–058 功能线冻结，其业务语义在 Rust 方案下重排。
4. **宿主与桥接拓扑**：Roost 原生核心作为独立进程/可执行程序运行；`dshroost` 仅作 DSH 适配桥接，经本机 IPC（JSON-RPC 2.0，版本握手、请求/响应与流式事件、取消、脱敏错误摘要、重连与幂等、本机鉴权）与核心交互；DSH 不是核心的唯一宿主。
5. **模块与扩展模型（0.x）**：受信任代码采用编译期内置模块 + 显式注册/特性开关；动态第三方插件后置，另立 ADR 评估（优先独立进程 JSON-RPC，次选 WASM Component Model）；不采用 `cdylib` 动态库插件；不做热插拔/HMR（沿用 ADR-0008「后续演进」的触发条件）。
6. **分阶段迁移与门禁**：
   - **Phase 0（方向与冻结）**：本 ADR 生效；TS 功能线冻结；现有 TS 代码保留为参考实现与行为规范，不提前删除；仅关键缺陷修复与桥接维护。
   - **Phase 1（Spike，Go/No-Go）**：限时构建最小纵切（内核两阶段子集、内嵌 SQLite + FTS5 与最小 session/messages、本地 echo CLI、dshroost JSON-RPC 原型、Windows/Linux 构建、体积/启动/内存实测、依赖与许可证清单）。以实测结果确认是否 Go；不达标则保留 TS 主线或改为热点 Rust 的渐进方案。
   - **Phase 2+（核心底座 → 接入与智能体 → 前端/桥接/平台 → 切换）**：按阶段迁移；每阶段以现有测试/场景/约定做 parity 对照（安全、隐私、取消与负向边界优先），保留可回退路径；全部切换前不删除 TS 参考实现。
7. **验收规范**：现有 1,346 条测试、13 个场景、ADR、规则（R-006–R-009 等）与约定文档（`docs/conventions/runtime-lifecycle{,.en}.md`、`docs/conventions/observability-errors{,.en}.md`、`docs/conventions/boundaries{,.en}.md`）作为语言无关的行为规范；049 交付的 K1 两阶段可见性语义与 ADR-0008 作为 Rust 内核对照。

## 后果

- **正面**：去除 Node 运行时依赖，具备单二进制跨平台分发基础；性能、内存与启动可控；宿主与核心解耦，`dshroost` 可复用于其他宿主；保留现有语义资产与测试资产作为迁移护栏。
- **代价与风险**：双栈过渡期（Rust 门禁/CI/测试与 TS 参考并行）；约 2.8 万行 TS 源码与 3.3 万行测试语义需要逐模块对齐；插件生态与现有 TS 模块包需重新规划；Android 需走原生绑定（如 UniFFI/Kotlin）；依赖许可证与供应链审计需建立。
- **缓解**：限时 spike + Go/No-Go；分阶段 parity 对照与可回退；先做受信任编译期内置模块，动态插件与热插拔延后；每阶段保留残余台账与复盘改进。

## 相关决策与后续

- 遵循 [ADR-0008](0008-kernel-service-lifecycle.md) 的内核生命周期与后续演进边界；遵循 [ADR-0007](0007-io-abstraction.md) 的输入/输出抽象方向，其最小 intents/receipts 语义将按 Rust 方案重排。
- 后续待立 ADR：Rust 技术栈与依赖清单（spike 定稿）、模块/动态插件模型、Android 绑定方案、WebUI/CLI 接口与打包、迁移切换与 TS 归档策略。
- 本 ADR 仅确定方向与阶段门禁；具体 crates/模块划分以 Phase 1 spike 报告与后续 ADR 为准。
