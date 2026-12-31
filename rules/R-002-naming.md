<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-002 统一命名

## 编号

R-002

## 来源

001 适配器服务契约审计（`docs/conventions/naming.md`）、002 CLI 与错误码审计（PR #8）。

## 规则描述

包名、模块名、服务契约、事件名、错误码与代码标识符必须遵循 `docs/conventions/naming.md`：具体服务名采用 `<domain>.<name>@<major>`（如 `adapter.qq-official@1`），事件名采用 `<domain>.<past-tense-verb>`（如 `message.received`），错误码采用 `ROOST-E-<DOMAIN>-<NNN>`（如 `ROOST-E-CLI-002`）。禁止冒号形式的服务名（如 `adapter:qq-official`）与默认导出；导出一律具名，布尔字段使用 `is` / `has` / `can` 前缀，时间字段带单位后缀。历史基础功能包名（如 `session-builtin`）、`provides` 中的 `platform:<name>` 平台声明、`scenarios/<module>/<slug>.scenario.yaml` 场景文件名与 pnpm 脚本别名（如 `test:scenario`）的例外以 `docs/conventions/naming.md` 对应条款为准。

## 对应门禁 / 测试

代码评审；后续 lint 规则（未落地前按 `docs/conventions/naming.md` 逐条核对）。

## 生效版本

0.1.0

## 状态

active

## 相关文档

`docs/conventions/naming.md`、`docs/conventions/naming.en.md`、`docs/adr/0001-monorepo-and-kernel-contract.md`。
