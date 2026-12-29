---
id: GLOSSARY-EN
title: Roost Glossary
lang: en
type: reference
status: active
updated: 2026-12-30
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
| 智能体运行时 | agent runtime | Conversation orchestration module |
| 组合包 | flavor | Preset combination of kernel and modules |
| 依赖中枢 | Depot | Dependency declaration, resolution, fetching and mounting |
| 能力协商 | capability negotiation | Adapters declare capabilities; feature modules degrade accordingly |
| 可逆副作用 | reversible effect | Registered resources roll back in LIFO order on unload |
| 隔离档 | isolation tier | in-process / worker / process |
| 契约 | contract | Versioned service interface |
| 发布通道 | release channel | snapshot / stable / lts; module channels edge / stable |
