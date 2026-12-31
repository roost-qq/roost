<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-005 覆盖率按 TS 源统计

## 编号

R-005

## 来源

003 质量门禁任务中的覆盖率口径审计（PR #9）；规划文档 §2.26 度量要求。

## 规则描述

代码覆盖率必须以 TypeScript 源文件（`packages/*/src/*.ts`）为统计口径；测试经类型剥离加载器直接运行 TS 源，覆盖率据此统计（当前无 dist→TS 映射环节；若未来改为针对构建产物执行测试，须将 lcov 的 `SF:` 映射回对应 TS 源）。禁止只统计 `dist/*.js` 编译产物或以产物覆盖率代替源码覆盖率。CI 只运行一遍测试并同时产出 junit 与 lcov，Codecov patch 检查与覆盖率阈值均按该口径执行，patch 覆盖率不得低于 85%。

## 对应门禁 / 测试

`check:gates`（003 落地）+ Codecov patch 检查（分支保护必需检查）；自 023 起新增自动检查 `scripts/check-coverage-source.mjs`（`check:gates` 的 `coverage-source` 项）：

- 根 `package.json` 的 `scripts["test:coverage"]` 必须启用 `--experimental-test-coverage` 并包含 `--test-coverage-include="packages/*/src/**/*.ts"`（包含项不得出现 `dist`）且输出 lcov 报告；
- `codecov.yml` 必须存在，`coverage.status.patch.default.target` 不得低于 85%，`ignore` 不得包含 `dist` 路径或忽略 TS 源文件，覆盖率路径过滤（`paths` / `include`）不得指向 `dist` 且须指向 `src`；
- 当 `coverage/lcov.info` 存在时，全部 `SF:` 必须是相对路径且匹配 `packages/<pkg>/src/**/*.ts`，不得为绝对路径、包含 `..` 或 `dist/`；文件不存在时跳过该子项但仍校验配置（不假失败）。

违规时输出 `文件:行号` 与原因并使 `check:gates` 失败。

## 生效版本

0.1.0（规则即刻生效；门禁随 003 落地，`coverage-source` 自动检查随 023 落地）。

## 状态

active

## 相关文档

`codecov.yml`、`AGENTS.md`、`docs/adr/0001-monorepo-and-kernel-contract.md`。
