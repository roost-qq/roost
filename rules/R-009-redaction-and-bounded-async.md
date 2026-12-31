<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-009 密钥脱敏表面与可取消/有界异步

## 编号

R-009

## 来源

复盘 `PM-0002`（审查 #23 脱敏不完整、取消不及时、`extra`/baseUrl 边界；#25 `[DONE]` 后 `reader.cancel()` 无界；#24 错误日志泄漏正文、失败回合）；约定 `docs/conventions/boundaries.md`。

## 规则描述

1. **脱敏表面枚举**：密钥集合必须覆盖主密钥与全部认证头值（`authorization`/`proxy-authorization`/`x-api-key`/`api-key`/`cookie` 及名称含 `token`/`secret`/`key`/`auth` 的自定义头）；统一脱敏入口必须覆盖顶层错误消息、嵌套 `cause` 链、`statusText`、响应体摘要、流内错误对象、`onDelta` 回调异常、配置/请求校验错误、agent 错误日志与错误回复；不得记录完整用户正文或服务端回显原文；错误/日志/返回不得包含密钥或认证头值。
2. **保留字段与边界输入**：扩展参数不得覆盖保留字段（如 provider `extra` 禁止覆盖 `model`/`messages`/`stream`/`temperature`/`max_tokens`）；URL/配置必须拒绝任何查询/片段标记（含空 `?`/`#`）；截断按 Unicode 字符边界不残留代理码元；畸形输入给出可读错误。
3. **取消及时且可中断**：流式处理须在每个事件/回调边界检查取消（同一网络块后续事件取消后不得继续处理或累积，并抛可读 `aborted`）；重试退避/等待必须与调用方 `AbortSignal` 与模块 `dispose()` 竞速并可立即结束，不发起后续尝试；超时/取消后的监听与定时器必须清理。
4. **有界清理**：`reader.cancel()` 等资源清理必须设短超时或采用不阻塞的尽力取消并吞掉错误，不得让请求、卸载或 dispose 永久挂起；错误路径与正常路径同等对待。
5. **失败回合**：模型/发送失败或未送达的回合不得污染下一轮上下文（成功送达后提交或等价回滚），并记录交付状态。

## 对应门禁 / 测试

代码评审 + 故障注入/病态流测试（永不 resolve 的 cancel/sleep、同块多事件取消、异常链/自定义头/statusText 脱敏、`extra` 保留字段、baseUrl 边界）；故障注入夹具由 022 落地；首轮回归见 021；失败回合不写历史、错误摘要脱敏/码点截断与日志正文边界由 024 落地。

## 生效版本

0.1.0（立即生效；修复见 021/022/024）。

## 状态

active

## 相关文档

`docs/conventions/boundaries.md`、`docs/postmortems/0002-first-review-p1-postmortem.md`、`packages/ai-provider-openai-compatible/README.md`。
