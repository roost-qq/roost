<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-003 五类场景覆盖

## 编号

R-003

## 来源

规划文档（ROOST-PLAN-001）§2.23–§2.26、首轮交付验收遗漏（真机群 @ 与 gateway 故障路径覆盖不足）、复盘 `PM-0001`、复盘 `PM-0002`（审查暴露跨租户/故障注入/跨模块交互场景缺失且门禁长期待落地）。

## 规则描述

功能完成必须附对应的场景 YAML（`scenarios/<module>/*.yaml`），声明 `given` / `when` / `expect`，并覆盖正常、边界、权限拒绝、故障降级、模块交互五类场景；场景必须包含**负向断言**（跨平台/跨机器人/跨成员来源隔离、身份冒充、未支持配置拒绝、存储/安装/取消故障注入、跨模块组合交互至少一条）；`expect` 为唯一断言字段，必填且不得为空（空断言、仅 `silent:false` 不得视为通过）；负向零发送场景不得只有被拒绝的输入而缺少目标可发送面，必须同时提供目标平台/目标账号的可发送服务（记录发送调用）与外部或伪造输入，使撤掉来源或权限检查时必然因误发而失败，避免 `silent:true` 假通过；故障降级场景须覆盖断线重连、心跳超时、重复投递、永不返回的等待/清理等失效路径，禁止以单元测试替代场景覆盖（单元负向测试仍必需，见 R-006–R-009）。

## 对应门禁 / 测试

`roost audit --tests` 已落地并作为 `check:gates` 的 `tests-audit` 检查执行（`scripts/check-gates.mjs` 调用 `packages/ui-cli/dist/audit.js`），逐项审计：

- `commands-catalog`：`docs/commands.json` 与 CLI 命令目录一致（不得手改，由 `pnpm gen:commands` 生成），每个命令至少一条有效测试引用（文件存在、不越界、测试名命中）且场景引用存在；
- `scenarios`：场景 YAML 可解析、id 必填且唯一、`expect` 为非空对象且满足非空 `replies` 或 `silent:true`（拒绝 `{}`、`replies: []`、仅 `silent:false`、非布尔 `silent`、缺失/非对象 `expect`）；
- `scenario-classes`：`scenarios/README.md` 场景清单与文件双向一致且 id 一致，类别属于五类（`权限拒绝/静默`、`权限拒绝/来源隔离` 等子类计入 `权限拒绝`），每个有场景的模块五类齐全且至少有一条真实负向场景（`权限拒绝*`、`when` 非空、`expect` 为 `silent:true` 或非空 `replies`，且非占位）；
- `scenario-count`：至少存在一个场景文件且其余场景检查全部通过（防止空目录假绿）。

`--json` 输出结构化报告，违规退出码 1、用法错误 2、全绿 0。`tests-audit` 为静态结构与清单审计，无法判断负向场景是否具备真实目标可发送面，故须以运行时改坏实证补足：负向来源隔离场景 `SC-ADAPTER-QQ-008` 的夹具在 `given.platform` 非 `qq-official` 时仍注册目标 `adapter.qq-official@1` 可发送服务（与外平台输入共存并发送记录），`expect.silent: true` 断言零发送；临时撤销 `cli/src/echo.ts` 来源过滤后场景必须因捕获一次误发而失败，还原后通过。场景运行器、测试夹具与基础对话场景由后续机制批次实施；验收时验收方检查负向场景实际运行且能拦截改坏。

## 生效版本

0.1.0（规则即刻生效；`tests-audit` 门禁已接入 `check:gates`）。

## 状态

active

## 相关文档

`scenarios/README.md`、`docs/postmortems/0001-qq-echo-legacy-gaps.md`、`docs/postmortems/0002-first-review-p1-postmortem.md`、规划文档（ROOST-PLAN-001）§2.23–§2.26。
