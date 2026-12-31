<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-007 模块安装与生命周期原子性

## 编号

R-007

## 来源

复盘 `PM-0002`（审查 #24 二次安装失败残留监听绕过黑名单；#19 `ctx.effect` 注册失败残留内核/计时器；#14 runner 工厂失败残留模块）；约定 `docs/conventions/boundaries.md`。

## 规则描述

模块 `apply`/`start` 的副作用（事件监听、服务注册、定时器、子插件、打开句柄）必须具备原子性：

1. 任一注册步骤失败时，必须逆序释放已完成的步骤（`off` 监听、移除已提供 service、关闭定时器/句柄），不得留下监听器、服务、定时器或句柄；重复安装/安装失败不得改变已运行实例的行为（如绕过黑名单、重复触发）。
2. 推荐顺序：先完成服务提供再订阅事件；或显式 try/catch 全量回滚。仅依赖“正常 dispose”不满足本规则。
3. 内核机制：`apply` 同步抛错或异步 reject 时，内核必须执行该 fiber 已登记的 disposer（`provide`/`on`/`effect`）并置 `DISPOSED`；不得只删除 fiber 记录而保留副作用。
4. 必须包含“部分安装失败/二次安装失败/卸载中途失败”的回归测试，断言无残留监听与服务且安全控制（黑名单/权限/开关）仍生效。

## 对应门禁 / 测试

代码评审 + 失败注入测试；内核 `startFiber` 失败回滚已由 022 落地并补测试（kernel 10 条），模块自回滚回归见 020/024。

## 生效版本

0.1.0（立即生效；内核回滚已由 022 落地）。

## 状态

active

## 相关文档

`docs/conventions/boundaries.md`、`docs/postmortems/0002-first-review-p1-postmortem.md`、`packages/kernel/src/index.ts`、`packages/agent-command/src/plugin.ts`。
