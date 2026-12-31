---
id: GLOSSARY
title: Roost 术语表
lang: zh-CN
type: reference
status: active
updated: 2026-12-31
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
| 智能体运行时 | agent runtime | 模型驱动、带上下文/工具/会话的运行时主体（对话为一类场景，不限于聊天） |
| 机器人 | bot | 平台侧账户/机器人实例（如 QQ 机器人），不等同于项目整体定位 |
| 多模态 | multimodal | 支持文本/语音/图像/文件/传感器/事件等多种输入与输出形态 |
| 模态 | modality | 输入/输出的内容形态（text/audio/image/file/sensor/event 等） |
| 输入信封 | Input Envelope | 平台中立的标准化输入事件（来源、模态、内容、附件、信任级别）；为后续输入/输出抽象规划的预留契约 |
| 输出意图 / 输出端 | Output Intent / Output Sink | 结构化输出请求与其投递实现（文本/语音/图像/动作/设备/Webhook 等） |
| 演进预留 | evolution headroom | 为后续平台/模态/输出端新增预留契约、能力协商与降级点，不预先堆实现 |
| 组合包 | flavor | 内核与模块的预设组合清单 |
| 依赖中枢 | Depot | 依赖声明、解析、获取与挂载系统 |
| 能力协商 | capability negotiation | 适配器声明能力，功能模块按能力降级 |
| 可逆副作用 | reversible effect | 模块注册的资源在卸载时按后进先出回滚 |
| 隔离档 | isolation tier | in-process / worker / process |
| 契约 | contract | 版本化的服务接口定义 |
| 发布通道 | release channel | snapshot / stable / lts；模块通道 edge / stable |
