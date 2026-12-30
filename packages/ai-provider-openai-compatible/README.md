---
id: PKG-AI-PROVIDER-OPENAI-COMPATIBLE
title: "@roost/ai-provider-openai-compatible OpenAI 兼容模型提供方"
lang: zh-CN
type: readme
status: active
updated: 2026-12-31
tags: [ai-provider, openai-compatible, streaming]
summary: 通过 ai.chat@1 契约接入 OpenAI 兼容的 /chat/completions 端点，支持流式输出、超时、分类重试、可读错误与全链路密钥脱敏。
related: [PKG-AI-PROVIDER-OPENAI-COMPATIBLE-EN]
---

# @roost/ai-provider-openai-compatible

## 用途

`ai-provider-openai-compatible` 是 Roost 的模型提供方模块（`kind: ai-provider`），向内核提供 `ai.chat@1` 服务。模块以 `POST ${baseUrl}/chat/completions` 调用 OpenAI 兼容端点，支持非流式与流式（SSE）对话、整次请求超时与流式空闲超时、按状态码与错误类型分类重试、可读错误信息，以及对 API 密钥的全程脱敏。

本模块为零第三方依赖的 L1 包，仅使用 Web 标准 `fetch`、`TextDecoder`、`AbortController` 与工作区契约包 `@roost/kernel`、`@roost/sdk`。

## 配置字段

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `baseUrl` | `string` | 是 | — | 模型服务基础地址，仅允许 `http:` 或 `https:`；尾部斜杠自动去除；不得包含任何 `?` 或 `#` 标记（含空查询、空片段） |
| `apiKey` | `string` | 是 | — | 提供方密钥，以 `Authorization: Bearer <apiKey>` 发送；不会出现在错误消息或日志中 |
| `model` | `string` | 是 | — | 默认模型名；单次请求的 `request.model` 可覆盖 |
| `timeoutMs` | `number` | 否 | `60000` | 非流式为整次请求超时；流式为两次数据之间的空闲超时，每收到一块数据重置 |
| `maxRetries` | `number` | 否 | `2` | 最大重试次数（非负整数），总尝试次数为 `1 + maxRetries` |
| `retryBaseDelayMs` | `number` | 否 | `500` | 指数退避基数，第 `attempt` 次重试（从 0 起）等待 `retryBaseDelayMs * 2^attempt` |
| `retryMaxDelayMs` | `number` | 否 | `8000` | 单次等待上限，同时约束指数退避与 `Retry-After` |
| `temperature` | `number` | 否 | — | 默认采样温度，单次请求的 `request.temperature` 可覆盖 |
| `maxTokens` | `number` | 否 | — | 默认最大输出 token 数（正整数），映射为 `max_tokens` |
| `headers` | `Record<string, string>` | 否 | `{}` | 追加或覆盖默认请求头（键名大小写不敏感）；敏感头（`authorization`、`proxy-authorization`、`x-api-key`、`api-key`、`cookie` 及名称含 `token`/`secret`/`key`/`auth` 的头）的值纳入脱敏集合 |
| `fetchImpl` | `typeof fetch` | 否 | `globalThis.fetch` | 测试注入的请求实现 |
| `sleepImpl` | `(ms: number) => Promise<void>` | 否 | `setTimeout` 等待 | 测试注入的重试等待实现，不产生真实等待 |
| `now` | `() => number` | 否 | `Date.now` | 时间源，用于解析 HTTP 日期格式的 `Retry-After` |

缺少 `baseUrl`、`apiKey` 或 `model`，或数值参数非有限、越界，`headers` 含非字符串值，注入点不是函数时，构造阶段抛出 `code: "config"` 的 `OpenAiCompatibleError`。配置错误消息不回显任何配置值。

## baseUrl 规则

- 仅接受 `http://` 或 `https://`，非法 URL 或其他协议视为配置错误。
- 原始输入（去除首尾空白后）不得包含任何 `?` 或 `#` 字符；即使 `new URL().search`/`hash` 为空串，`https://host/v1?`、`https://host/v1#` 等也一律拒绝。错误消息只说明存在查询串或片段标记，不回显原始地址。
- 去除末尾全部 `/` 后，请求地址固定为 `${baseUrl}/chat/completions`。
- 模块**不会自动补 `/v1`**：`baseUrl` 通常应包含服务商前缀（如 `https://api.example.com/v1` 或 `https://gateway.example.com/openai/v1`）。

## 请求与响应

请求头默认包含 `content-type: application/json`、`authorization: Bearer ${apiKey}` 与 `accept`（流式为 `text/event-stream`，非流式为 `application/json`）；`headers` 中同名（忽略大小写）的键会覆盖默认值。

请求体为 `{ model, messages, stream, ...(temperature !== undefined && { temperature }), ...(maxTokens !== undefined && { max_tokens: maxTokens }), ...extra }`。`messages` 原样传递，仅做浅校验：必须为非空数组，每项含字符串 `role` 与 `content`。`extra` 用于补充扩展字段（如 `stream_options`、`response_format`、`tools`、`user`），但不得包含保留字段 `model`、`messages`、`stream`、`temperature`、`max_tokens`：命中任一保留字段时在发起请求前抛出 `code: "config"`、`retryable: false` 的错误，消息只列出字段名，不回显字段值。

- 非流式 `chat(request)`：始终发送 `stream: false`。解析 `choices[0].message.content`（缺失或为 `null` 时视为空串），`finish_reason` 映射为 `finishReason`，`model` 原样返回，`usage.prompt_tokens` / `completion_tokens` / `total_tokens` 映射为 `promptTokens` / `completionTokens` / `totalTokens`（缺失字段不出现）。`choices` 缺失或非数组视为 `parse` 错误。
- 流式 `chatStream(request, onDelta)`：始终发送 `stream: true`。使用 `TextDecoder` 增量解码并按 SSE 规则解析：事件以空行分隔，支持 `\r\n`、`\n`、`\r` 行尾、跨网络分块、多行 `data:`、注释行 `:`、`event:`/`id:`/`retry:` 忽略、BOM 与 `data: [DONE]` 结束。每个 JSON 块取 `choices[0].delta.content`，仅当其为非空字符串时按顺序回调 `onDelta` 并累计到最终 `content`；空 `choices`、无 `content` 或 `content: null` 均容错忽略。`finish_reason`、`model` 与末包 `usage` 纳入最终响应；服务端未发送 `[DONE]` 但流正常结束时按已完成处理；收到 `[DONE]` 后尽力取消读取器以释放底层连接，不再读取后续数据，取消等待有 20ms 上限，底层 `cancel()` 永不返回也不会阻塞返回。每个事件处理前后检查取消状态：若 `onDelta` 内触发调用方取消，同一数据块中后续事件不再处理、不再调用 `onDelta`、不累计后续内容，并立即中止读取、抛出 `code: "aborted"`。`onDelta` 抛出异常时中止并取消流，以 `code: "aborted"` 的可读错误向上传播，消息与 cause 链均经脱敏。

## 超时、取消与重试

- 非流式：每次尝试使用独立 `AbortController` 与定时器，超时覆盖请求发送与响应体读取全过程；超时后抛出 `code: "timeout"`。
- 流式：`timeoutMs` 为空闲超时，从发起请求起计时，每收到一块数据重置；超时后中止并抛出 `code: "timeout"`。
- 调用方 `request.signal` 已中止或期间中止：立即中止请求并抛出 `code: "aborted"`，不重试。模块 `dispose()` 同样中止全部在途请求并拒绝后续调用。
- 重试退避等待与调用方 `AbortSignal`、模块 `dispose()` 竞速：等待期间（即使 `sleepImpl` 永不 resolve）收到取消或卸载会立即结束等待并抛出对应 `code: "aborted"` 错误，清理监听与计时器，不再发起下一次尝试或 HTTP 请求。等待正常结束后若模块已卸载，同样不再重试。
- 重试范围：非流式整次尝试；流式仅限尚未收到成功响应头、尚未开始消费响应体之前的建连、超时与可重试 HTTP 状态失败。一旦收到成功响应并开始消费流（无论是否已经触发 `onDelta`），后续解析或网络错误均不重试。
- 可重试：网络错误（`fetch` 抛错，如 `TypeError`）、超时、HTTP `408`、`409`、`425`、`429` 与 `5xx`。
- 不重试：`400`、`401`、`403`、`404`、`422` 等其他 4xx、配置错误、解析错误、`onDelta` 回调错误、调用方中止与模块卸载中止。
- 等待时间：响应头 `Retry-After`（秒数或符合 RFC 9110 形态的 HTTP 日期，非法值按缺失处理）存在且可解析时优先采用，并按 `retryMaxDelayMs` 截断；否则采用 `min(retryMaxDelayMs, retryBaseDelayMs * 2^attempt)`。等待经 `sleepImpl` 执行。
- 重试耗尽或遇到不可重试错误时抛出最后一次的可读错误；重试耗尽的消息附带 `(after N attempts)`，错误对象带 `attempts` 字段。

## 错误分类

`OpenAiCompatibleError` 字段：`code`、`status?`、`retryable`、`attempts?`；消息以 `ai-provider-openai-compatible:` 开头，包含 HTTP 状态与截断到 300 字符的提供方错误摘要（优先 `error.message`，其次原文），并先经脱敏。脱敏覆盖：配置的 `apiKey`、`headers` 中敏感头的值、`Bearer ...`/`Basic ...`/`sk-...` 形状、`?api_key=`/`&key=` 查询参数及 `api_key=`/`apikey=`/`token=`/`secret=` 等键值形态；`response.statusText`、流内错误对象、非法 JSON 片段与 `onDelta` 抛错消息均经同一脱敏。所有对外错误的 `cause` 链替换为逐层脱敏的独立副本，不保留含原始消息的异常对象。

| `code` | 触发场景 | `retryable` | `status` |
|---|---|---|---|
| `config` | 配置或请求参数非法（含 `baseUrl` 查询/片段标记、`extra` 保留字段） | `false` | — |
| `aborted` | 调用方中止、模块卸载中止、`onDelta` 回调抛错 | `false` | — |
| `timeout` | 非流式整次超时或流式空闲超时 | `true` | — |
| `network` | `fetch` 或响应体读取抛出网络异常 | `true` | — |
| `http` | 非 2xx 响应 | `408/409/425/429/5xx` 为 `true`，其余为 `false` | HTTP 状态码 |
| `parse` | 非 JSON 响应、缺少 `choices` 数组、SSE 数据块非法 JSON 或流内错误对象 | `false` | — |

## 使用示例

```ts
import { createContext } from "@roost/kernel";
import { openAiCompatibleModule } from "@roost/ai-provider-openai-compatible";
import type { AiChatService } from "@roost/sdk";

const ctx = createContext();
ctx.plugin(openAiCompatibleModule, {
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test-not-real", // 仅示意，请替换为真实密钥
  model: "example-model",
  timeoutMs: 60000,
});

const chat = ctx.get<AiChatService>("ai.chat@1");
const reply = await chat.chat({
  messages: [{ role: "user", content: "你好" }],
});

const streamed = await chat.chatStream(
  { messages: [{ role: "user", content: "讲个笑话" }] },
  (delta) => process.stdout.write(delta),
);
```

## 失败条件与未做

- 失败条件：配置字段缺失或非法、`baseUrl` 含查询/片段标记、`extra` 含保留字段、提供方返回非 2xx、响应不是合法 JSON 或缺少 `choices` 数组、流内数据块不是合法 JSON、网络不可达、超过超时时间、调用方中止或模块已卸载。以上情况均抛出带明确 `code` 的 `OpenAiCompatibleError`。
- 未做：工具调用（function calling）、多模态内容块、MCP、路由/多模型池与回退链、计费账本、`stream_options` 自动注入、UI 与面板配置、真实网络与密钥集成测试。
