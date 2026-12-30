---
id: PM-0002
title: PM-0002 首轮审查 P1 问题复盘
lang: zh-CN
type: postmortem
status: active
updated: 2026-12-30
tags: [postmortem, security, boundaries, review]
summary: 登记 2026-12-30 首轮审查 5 项 P1（跨平台误发、策略静默忽略、身份字符串误匹配、群开关 fail-open、部分安装残留）的七步闭环、根因分类与 R-006–R-009 防复发机制。
related: [PM-0002-EN]
---
<!-- SPDX-License-Identifier: MPL-2.0 -->

# PM-0002 首轮审查 P1 问题复盘

## 概述

本复盘依据规划 §2.26「问题闭环与自我迭代」与规则库流程，登记 `Roost-Review-2026-12-30.md` 确认的 5 项 P1 安全问题，并给出跨模块举一反三与机制修复安排。审查对应的修复由任务 020（P1 安全修复）与 021（Provider 边界修复）执行；本复盘只登记根因、规则与机制，不替代修复任务。

| 序号 | 问题（PR） | 最小复现 | 根因类别 | 关联规则 | 状态 |
|---|---|---|---|---|---|
| 1 | 共享上下文时其他平台/机器人消息被转发到 QQ（#14） | echo 模块订阅全部 `message.received` 并固定取 `adapter.qq-official@1` | `cross-tenant-origin` | R-008 | 修复中（020） |
| 2 | 显式配置 `group: per-member/hybrid` 仍共享群历史（#22） | `resolveScopeId` 未校验 `group`/`memoryScope`/`threadInherit`，生成相同群作用域 | `config-unvalidated` | R-006 | 修复中（020） |
| 3 | `platform:id` 管理员被另一平台同名原始 id 冒充（#24） | `matchesIdentity` 把 `platform:id` 条目与任意平台 `target.id` 做等值比较 | `stringly-keyed-identity` | R-006 | 修复中（020） |
| 4 | 群关闭写入失败仍报成功、读异常回退放行（#24） | fake kv `set`/`get` 抛错后 `setEnabled` 吞错、`isEnabled` 回退默认 true | `fail-open-control` | R-006 | 修复中（020） |
| 5 | 二次安装失败残留监听器绕过黑名单（#24） | 同上下文二次 `ctx.plugin(agentCommandModule)` 抛错后监听器仍在 | `partial-apply-no-rollback` | R-007 | 修复中（020，内核机制另立） |

## 1. 现象与复现

上述 5 项均由审查在隔离环境构造最小复现并核实；主会话已对照 main `2e2b581` 源码确认成立（复现细节见 `Roost-Review-2026-12-30.md` 与 `handoff-roost/020-p1-security/task.md`）。同一审查中 #23/#25（Provider 脱敏、取消、`extra`/baseUrl、`[DONE]` 取消无界）与 #18/#24 其余 P2（并发被动回复、跨机器人路由、失败回合污染历史、日志泄正文等）属同根因类别，归入后续批次。

## 2. 根因分析（5 Whys）

- **共同直接原因**：边界实现按“单平台、单租户、正常路径、开发便利”编写——固定适配器服务名、宽松字符串身份匹配、catch 后回退默认、先订阅后注册。
- **机制原因**：
  1. 内核 `Kernel.startFiber` 在 `apply` 抛错时不执行已登记 `provide/on` 的 disposer，部分安装不能自动回滚；
  2. SDK/模块无共享的身份解析、键编码/转义、配置校验工具，`matchesIdentity`、群开关 key、`scopeId` 三处独立手写字符串拼接/解析，且都缺分隔符碰撞测试；
  3. `ScopePolicy` 类型包含未来字段而解析器不校验未实现值，类型系统给出“支持”假象；
  4. 安全控制（群开关）与开发便利（内存降级）共用 catch 降级路径，没有 fail-closed 状态机；
  5. 脱敏与取消没有统一设施：密钥来源/错误表面未枚举，异步边界（逐 SSE 事件、退避等待、`reader.cancel` 清理）未要求可取消或有界。
- **流程原因**：任务书把“留扩展点/缺存储降级/支持 `platform:id` 与纯 id”写成宽泛要求，未写解析语法、未支持必须拒绝、安全失败语义、回滚与取消规则；验收以覆盖率（patch ≥85%）、正常路径测试与有限改坏为主，没有独立对抗审查与跨平台/故障注入负向矩阵；规则 R-003 场景覆盖门禁长期“待落地”，R-004 自 001 登记未闭环，“登记≠执行”；CodeScene/Codecov 不检查安全语义；单模型自实现+自报告共享假设盲区。
- **影响范围**：所有事件驱动模块的来源过滤、所有字符串键/身份构造、所有配置降级与部分安装路径、所有密钥/取消边界；审查 P2 列表同属这些类别。

## 3. 举一反三

| 机制缺陷 | 本轮已发现 | 需持续扫描 |
|---|---|---|
| 字符串拼接当结构键 | `matchesIdentity`、群开关 key（冒号碰撞）、`scopeId`（U+001F 碰撞）、共库 `user_version` | 全仓 `:${`、`split(":")`、`join(SEPARATOR)`、Map key、迁移标识 |
| 不支持配置静默忽略 | `ScopePolicy` 未实现字段、自定义 `sessionService`/`aiService` 不生效 | 所有含未来字段的类型/配置（trigger/output/provider/manifest） |
| 降级即放行 | 群开关读写错误、echo send 失败路径 | 所有权限/安全/限流控制的 catch 分支 |
| 部分安装无回滚 | 二次插件安装、`ctx.effect` 注册失败（#19）、runner 工厂抛错（#14 P2） | 内核 `startFiber` 与所有模块 `apply`/`start` 注册顺序 |
| 脱敏/取消边界不全 | statusText/自定义头/cause 链、同 chunk 取消后继续处理、退避不可取消、`reader.cancel` 无界 | Provider 错误/流/重试/清理，agent 日志/错误回复 |
| 边界输入假设 | `extra` 覆盖保留字段、baseUrl 空 `?`/`#`、短截断代理码元、pack 预发布版本 | 所有选项合并、URL 校验、截断、SemVer 解析 |

## 4. 机制修复

1. 内核：`apply` 同步抛错或异步 reject 时逆序执行本 fiber 已登记 disposer 并置 `DISPOSED`（另立内核机制任务）。
2. SDK：提供统一 `parseIdentity`（限定平台身份 vs 纯 id 语法）、`encodeKeyComponent`/结构化键、`ScopePolicy` 校验与统一脱敏接口，各模块改用并带碰撞/冒充测试。
3. 安全默认：未支持策略/配置/保留字段一律显式拒绝；安全控制 fail-closed；provider 敏感值枚举并统一脱敏；等待与清理可取消或有界。
4. Test-kit：多平台/多机器人/跨租户夹具与故障注入工具（抛错 kv、永不 resolve 的流/取消/等待、重复安装、部分 apply 失败）；runner 拒绝空断言（#10 P2）；落地 `roost audit --tests` 为 CI 必过项（R-003）。
5. 任务书与验收模板（`handoff-roost/templates/`）：强制威胁模型、负向矩阵、旧规则核对与独立对抗探针（见 §5）。

## 5. 固化防复发

- 新增规则：`R-006-fail-closed-boundaries`、`R-007-atomic-module-lifecycle`、`R-008-cross-tenant-origin-isolation`、`R-009-redaction-and-bounded-async`（中英配对，来源 PM-0002）。
- 约定文档：`docs/conventions/boundaries.md`（中英配对），汇总身份/键、显式拒绝、fail-closed、回滚、脱敏、取消与负向测试清单。
- 任务书模板与验收清单：`handoff-roost/templates/task-template.md`、`handoff-roost/templates/acceptance-checklist.md`；主会话 SOP 同步更新。
- 审查建议的联调/发布门禁：P1 修复与负向测试合入前，不进行多平台/多机器人共用上下文及依赖成员隔离的正式部署；`host-dsh`/`host-android` 的 P2 修复前不做真机/产品化验收。
- R-003 更新：场景覆盖须含跨租户/故障注入/跨模块交互，且 `roost audit --tests` 需实际接入 `check:gates`（不再长期待落地）；R-004 表情透传纳入修复批次。

## 6. 验证

- 修复验证：020/021 先补复现测试后修复；机制修复（内核回滚、SDK 工具、test-kit 夹具、`audit --tests`）以“旧缺陷重新注入仍被拦截”的改坏实证验收。
- 门禁验证：新增规则/复盘通过 `check:gates` 的 spdx/lines/docs/module-size/docs-index 检查；后续自动化门禁落地后纳入 CI。

## 7. 度量

- 根因类别分布（本轮 5 P1）：`cross-tenant-origin` 1、`config-unvalidated` 1、`stringly-keyed-identity` 1、`fail-open-control` 1、`partial-apply-no-rollback` 1；流程类归因 `governance-gap`（负向矩阵与场景门禁缺失）。
- 复发统计：类别重复出现触发机制级复盘；三次以上升级为架构/流程提案（RFC）。修复耗时与复发次数在修复任务验收后回填。
