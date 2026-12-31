---
id: GLOSSARY-EN
title: Roost Glossary
lang: en
type: reference
status: active
updated: 2026-12-31
tags: [glossary, terminology]
summary: Unified terminology and English translations for the Roost project.
related: [GLOSSARY]
translationOf: GLOSSARY
---

# Roost Glossary

| 中文 | English | Note |
|---|---|---|
| 内核 | kernel | `@roost/kernel`, headless runtime independent of any shell |
| 外壳 | shell | Process entry and Host API implementation, e.g. `host-node` |
| 模块 | module | Removable unit declared by a manifest (kind, permissions, deps, platforms) |
| 适配器 | adapter | Platform I/O module |
| 智能体运行时 | agent runtime | Model-driven runtime actor with context/tools/sessions (chat is one scenario, not the limit) |
| 机器人 | bot | Platform-side account/bot instance (e.g. a QQ bot), not the project positioning itself |
| 多模态 | multimodal | Support for text/voice/image/file/sensor/event inputs and outputs |
| 模态 | modality | Content form of input/output (text/audio/image/file/sensor/event, etc.) |
| 输入信封 | Input Envelope | Platform-neutral normalized input event (source, modality, content, attachments, trust level); reserved contract of the planned input/output abstraction |
| 输出意图 / 输出端 | Output Intent / Output Sink | Structured output request and its delivery implementation (text/speech/image/actions/devices/webhooks, etc.) |
| 演进预留 | evolution headroom | Reserved contracts, capability negotiation and fallback points for future platforms/modalities/output sinks, without pre-building features |
| 组合包 | flavor | Preset combination of kernel and modules |
| 依赖中枢 | Depot | Dependency declaration, resolution, fetching and mounting |
| 能力协商 | capability negotiation | Adapters declare capabilities; feature modules degrade accordingly |
| 可逆副作用 | reversible effect | Registered resources roll back in LIFO order on unload |
| 隔离档 | isolation tier | in-process / worker / process |
| 契约 | contract | Versioned service interface |
| 发布通道 | release channel | snapshot / stable / lts; module channels edge / stable |
