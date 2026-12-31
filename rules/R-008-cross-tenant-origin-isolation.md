<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-008 跨平台、跨机器人与跨成员来源隔离

## 编号

R-008

## 来源

复盘 `PM-0002`（审查 #14 共享上下文时其他平台/机器人消息被转发到 QQ；#24 同平台不同机器人路由错误；#22 成员隔离配置被忽略）；约定 `docs/conventions/boundaries.md`。

## 规则描述

1. **事件来源过滤**：事件驱动模块（agent、echo、命令等）处理 `message.received` 时必须校验消息来源：至少 `platform` 与 `botAccount/botId`（涉及多成员隔离时包括 `channel` 与成员）；不得对所有入站消息无条件使用固定适配器服务（如固定 `adapter.qq-official@1`）发送。
2. **路由与账户核验**：发送前按 `platform + botAccount` 选择适配器并核对适配器账户与消息 `botId` 一致；多机器人不得把其他账户的消息交给当前账户服务发送；回复只能回到来源入口。
3. **作用域与成员隔离**：未实现的隔离策略（如成员级 `per-member`/`hybrid`）必须显式拒绝，不得静默退化为群共享；跨平台/跨机器人/跨成员共享上下文仅在显式支持并通过负向测试后允许。
4. **负向测试**：多平台适配器/多机器人/多成员夹具必须覆盖：非本平台/非本账户入站不发送、回复路由正确、成员上下文互不串入、共享上下文时跨来源不转发。

## 对应门禁 / 测试

代码评审 + 负向测试：多平台/多账户夹具由 022（test-kit hub）落地，真实负向来源隔离场景由 023（SC-ADAPTER-QQ-008，`roost audit --tests`）落地，账户级路由/核验由 024 落地；场景覆盖见 R-003；修复首轮见 020（#14/#22）。

## 生效版本

0.1.0（立即生效；修复见 020/022/023/024）。

## 状态

active

## 相关文档

`docs/conventions/boundaries.md`、`docs/postmortems/0002-first-review-p1-postmortem.md`、`packages/cli/src/echo.ts`、`packages/agent-command/src/plugin.ts`。
