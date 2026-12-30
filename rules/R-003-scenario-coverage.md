<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-003 五类场景覆盖

## 编号

R-003

## 来源

规划文档 §2.23–§2.26、001/002 验收遗漏（真机群 @ 与 gateway 故障路径覆盖不足）、复盘 `PM-0001`。

## 规则描述

功能完成必须附对应的场景 YAML（`scenarios/<module>/*.yaml`），声明 `given` / `when` / `expect`，并覆盖正常、边界、权限拒绝、故障降级、模块交互五类场景；`expect` 为唯一断言字段，必填且不得为空。场景应可在沙箱中重放；故障降级场景须覆盖断线重连、心跳超时与重复投递等失效路径，禁止以单元测试替代场景覆盖。

## 对应门禁 / 测试

`roost audit --tests`（待落地）；场景运行器与五类场景补齐由 004 / 006 任务实施。

## 生效版本

0.1.0（规则即刻生效；自动化门禁随审计命令落地）。

## 状态

active

## 相关文档

`scenarios/README.md`、`docs/postmortems/0001-qq-echo-legacy-gaps.md`、`Roost产品线规划-v1.0.md` §2.23–§2.26。
