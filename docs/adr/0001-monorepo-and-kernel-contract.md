---
id: ADR-0001
title: ADR-0001 单仓结构与内核契约基线
lang: zh-CN
type: adr
status: active
updated: 2026-12-30
tags: [adr, monorepo, kernel]
summary: Roost 采用单仓多包结构；内核零运行时依赖，仅通过 Host API 访问平台能力；包产物以 tsc 生成的 JS 发布。
related: [ADR-0001-EN]
---

# ADR-0001 单仓结构与内核契约基线

## 背景

Roost 新线需要同时承载内核、SDK、Depot、外壳与模块，并在桌面、DSH 插件与移动端复用同一内核。

## 决策

1. 采用 pnpm 工作区单仓，包位于 `packages/*`，统一使用 `@roost/*` 作用域。
2. `@roost/kernel` 零运行时依赖，只使用 Node 内置与 Web 标准；不直接绑定任何外壳。
3. 模块通过 `apply(ctx, config)` 注册能力，所有副作用经 `ctx.effect`、`ctx.on`、`ctx.provide` 等可逆接口登记，卸载按后进先出回滚。
4. `@roost/host-node` 是唯一直接导入 `node:fs`、`node:crypto`、`node:os` 的包，对外提供 Host API。
5. 源码以 TypeScript 为准，发布产物由 `tsc` 生成到 `dist/`；测试针对发布产物运行。
6. 主许可为 MPL-2.0；新文件带 SPDX 头。

## 影响

- 新增包遵循同一目录与脚本约定（`build`、`typecheck`）。
- 移动端外壳以原生桥实现同一 Host API，不直接运行 Node 内置模块。
- 包依赖方向：`cli → host-node`、`sdk` 独立；内核不依赖任何 `@roost/*` 包。
