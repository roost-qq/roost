---
id: ADR-0001
title: ADR-0001 单仓结构与内核契约基线
lang: zh-CN
type: adr
status: active
updated: 2026-12-31
tags: [adr, monorepo, kernel]
summary: Roost 采用单仓多包结构；内核零运行时依赖，node:* 直接导入按 L1 白名单约束；TS 为唯一源码真相，测试直接运行 TS 源，tsc 生成 dist/ 发布产物。
related: [ADR-0001-EN]
---

# ADR-0001 单仓结构与内核契约基线

## 背景

Roost 新线需要同时承载内核、SDK、Depot、外壳与模块，并在桌面、DSH 插件与移动端复用同一内核。

## 决策

1. 采用 pnpm 工作区单仓，包位于 `packages/*`，统一使用 `@roost/*` 作用域。
2. `@roost/kernel` 零运行时依赖，只使用 Node 内置与 Web 标准；不直接绑定任何外壳。
3. 模块通过 `apply(ctx, config)` 注册能力，所有副作用经 `ctx.effect`、`ctx.on`、`ctx.provide` 等可逆接口登记，卸载按后进先出回滚。
4. `node:*` 直接导入按 L1 白名单约束（与 `scripts/check-l1.mjs` 的 `NODE_ALLOWLIST` 一致）：`host-node` 与 `cli` 允许全部 `node:*`，`depot` 仅 `node:crypto`，`ui-cli` 仅 `node:fs` / `node:path`，`ui-web` 仅 `node:http` / `node:fs` / `node:path` / `node:url` / `node:os`；其余包不直接导入 `node:*`，对外能力经 `@roost/host-node` 的 Host API 提供。
5. 源码以 TypeScript 为唯一真相，发布产物由 `tsc` 生成到 `dist/`；`pnpm test` / `test:coverage` 经类型剥离加载器（`packages/kernel/test/ts-loader.mjs`）直接运行 TS 源并按 TS 源统计覆盖率，`dist/` 用于发布、CLI 冒烟与 `tests-audit`。
6. 主许可为 MPL-2.0；新文件带 SPDX 头。

## 影响

- 新增包遵循同一目录与脚本约定（`build`、`typecheck`）。
- 移动端外壳以原生桥实现同一 Host API，不直接运行 Node 内置模块。
- 包依赖方向：`cli → host-node`、`sdk` 独立；内核不依赖任何 `@roost/*` 包。
