<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-006 fail-closed 边界与显式拒绝

## 编号

R-006

## 来源

复盘 `PM-0002`（审查 #22 策略静默忽略、#24 身份字符串误匹配与群开关 fail-open）；约定 `docs/conventions/boundaries.md`。

## 规则描述

安全相关边界必须默认拒绝、结构清晰、未支持项显式拒绝，禁止静默忽略或宽松回退：

1. **身份匹配**：`platform:id` 为限定平台身份（按第一个 `:` 切分，后续 `:` 属于 id），仅当 platform 与 id 均相等时匹配；不含 `:` 的条目为平台无关原始 id，仅与 `target.id` 相等时匹配；空/畸形条目不匹配；禁止把限定条目与另一平台 `target.id` 做原始相等比较，禁止宽松回退。
2. **键编码**：作为 Map/存储键的复合字段（`scopeId`、群开关键、缓存键、迁移标识等）必须使用结构化编码或可逆转义，并带分隔符/控制字符碰撞测试；禁止未转义裸拼接。
3. **未支持配置显式拒绝**：类型中作为扩展点的字段（如 `ScopePolicy.group: "per-member" | "hybrid"`、`memoryScope`、`threadInherit`、未支持 `dmScope`/`container`，以及 provider 保留字段、自定义服务名）在实现前必须校验并抛出可读错误；禁止静默忽略或按默认处理。
4. **安全控制 fail-closed**：权限、群开关、黑白名单、限流等控制在持久化/读取失败时默认拒绝并返回可读失败；写入必须成功落盘后才更新内存/报告成功；读取异常保持最后已知拒绝状态，无已知状态则拒绝；开发降级仅限显式、告警、文档化的“存储未提供”场景。

## 对应门禁 / 测试

代码评审 + 单元/集成负向测试（身份冒充、键碰撞、未支持策略、故障注入）；SDK `parseIdentity`/`matchesIdentity`/`encodeKey`/`decodeKey` 已由 022 落地，群开关键结构化 v2 由 024 落地，`roost audit --tests` 由 023 接入 `check:gates`；自动化 lint/配置校验后续落地。修复任务 020 提供首轮回归。

## 生效版本

0.1.0（立即生效；修复见 020/022/023/024）。

## 状态

active

## 相关文档

`docs/conventions/boundaries.md`、`docs/postmortems/0002-first-review-p1-postmortem.md`、`packages/agent-command/README.md`、`packages/sdk/src/session.ts`。
