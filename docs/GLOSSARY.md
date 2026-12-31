---
id: GLOSSARY
title: Roost 术语表
lang: zh-CN
type: reference
status: active
updated: 2026-12-30
tags: [glossary, terminology]
summary: Roost 项目统一术语与英文译法。
related: [GLOSSARY-EN]
---

# Roost 术语表

| 中文 | English | 说明 |
|---|---|---|
| 内核 | kernel | `@roost/kernel`，无界面、不绑定外壳的运行时 |
| 外壳 | shell | 进程入口与宿主接口实现，如 `host-node` |
| 模块 | module | 可装卸单元，清单声明类型、权限、依赖与平台 |
| 适配器 | adapter | 平台消息收发模块 |
| 智能体运行时 | agent runtime | 对话编排模块 |
| 组合包 | flavor | 内核与模块的预设组合清单 |
| 依赖中枢 | Depot | 依赖声明、解析、获取与挂载系统 |
| 能力协商 | capability negotiation | 适配器声明能力，功能模块按能力降级 |
| 可逆副作用 | reversible effect | 模块注册的资源在卸载时按后进先出回滚 |
| 隔离档 | isolation tier | in-process / worker / process |
| 契约 | contract | 版本化的服务接口定义 |
| 发布通道 | release channel | snapshot / stable / lts；模块通道 edge / stable |
