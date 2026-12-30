<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-005 覆盖率按 TS 源统计

## 编号

R-005

## 来源

003 质量门禁任务中的覆盖率口径审计（`handoff-roost/003-quality-gates/task.md`）；规划文档 §2.26 度量要求。

## 规则描述

代码覆盖率必须以 TypeScript 源文件（`packages/*/src/*.ts`）为统计口径，通过测试覆盖构建产物时须将 lcov 的 `SF:` 映射回对应 TS 源；禁止只统计 `dist/*.js` 编译产物或以产物覆盖率代替源码覆盖率。CI 只运行一遍测试并同时产出 junit 与 lcov，Codecov patch 检查与覆盖率阈值均按该口径执行，patch 覆盖率不得低于 85%。

## 对应门禁 / 测试

`check:gates`（003 落地）+ Codecov patch 检查（分支保护必需检查）；覆盖率自检以 `SF:` 全部落在 `packages/*/src/*.ts` 且无 `dist/` 为准。

## 生效版本

0.1.0（规则即刻生效；门禁随 003 落地）。

## 状态

active

## 相关文档

`codecov.yml`、`AGENTS.md`、`docs/adr/0001-monorepo-and-kernel-contract.md`。
