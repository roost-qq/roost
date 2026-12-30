---
id: PKG-AI-PROVIDER-OPENAI-COMPATIBLE-EN
title: "@roost/ai-provider-openai-compatible OpenAI-Compatible Model Provider"
lang: en
type: readme
status: active
updated: 2026-12-31
tags: [ai-provider, openai-compatible, streaming]
summary: Connects to OpenAI-compatible /chat/completions endpoints through the ai.chat@1 contract with streaming, timeouts, classified retries, readable errors and end-to-end secret redaction.
related: [PKG-AI-PROVIDER-OPENAI-COMPATIBLE]
---

# @roost/ai-provider-openai-compatible

## Purpose

`ai-provider-openai-compatible` is a Roost model provider module (`kind: ai-provider`) that provides the `ai.chat@1` service to the kernel. It calls OpenAI-compatible endpoints with `POST ${baseUrl}/chat/completions` and supports non-streaming and streaming (SSE) chat, whole-request and stream idle timeouts, retries classified by status code and error type, readable error messages, and end-to-end API key redaction.

This is a zero-third-party-dependency L1 package that uses only the Web standards `fetch`, `TextDecoder` and `AbortController` plus the workspace contract packages `@roost/kernel` and `@roost/sdk`.

## Configuration fields

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `baseUrl` | `string` | Yes | — | Provider base URL; only `http:` or `https:` is allowed; trailing slashes are stripped; any `?` or `#` marker (including empty query/fragment) is rejected |
| `apiKey` | `string` | Yes | — | Provider key sent as `Authorization: Bearer <apiKey>`; never appears in error messages or logs |
| `model` | `string` | Yes | — | Default model name; `request.model` overrides it per call |
| `timeoutMs` | `number` | No | `60000` | Whole-request timeout for non-streaming calls; idle timeout between chunks for streaming calls, reset on every chunk |
| `maxRetries` | `number` | No | `2` | Maximum retries (non-negative integer); total attempts are `1 + maxRetries` |
| `retryBaseDelayMs` | `number` | No | `500` | Exponential backoff base; retry `attempt` (zero-based) waits `retryBaseDelayMs * 2^attempt` |
| `retryMaxDelayMs` | `number` | No | `8000` | Upper bound for each wait, applied to both exponential backoff and `Retry-After` |
| `temperature` | `number` | No | — | Default sampling temperature; `request.temperature` overrides it |
| `maxTokens` | `number` | No | — | Default maximum output tokens (positive integer), mapped to `max_tokens` |
| `headers` | `Record<string, string>` | No | `{}` | Extra or overriding request headers (case-insensitive keys); sensitive header values (`authorization`, `proxy-authorization`, `x-api-key`, `api-key`, `cookie`, and any name containing `token`/`secret`/`key`/`auth`) join the redaction set |
| `fetchImpl` | `typeof fetch` | No | `globalThis.fetch` | Fetch implementation injected by tests |
| `sleepImpl` | `(ms: number) => Promise<void>` | No | `setTimeout` wait | Retry wait injected by tests so no real waiting occurs |
| `now` | `() => number` | No | `Date.now` | Clock used to parse HTTP-date `Retry-After` values |

Missing `baseUrl`, `apiKey` or `model`, non-finite or out-of-range numeric options, non-string header values, or non-function injection points throw an `OpenAiCompatibleError` with `code: "config"` during construction. Configuration error messages never echo configuration values.

## baseUrl rules

- Only `http://` and `https://` are accepted; malformed URLs or other protocols are configuration errors.
- The raw input (after trimming whitespace) must not contain any `?` or `#` character; even when `new URL().search`/`hash` is an empty string, values such as `https://host/v1?` or `https://host/v1#` are rejected. Error messages only state that a query or fragment marker is present and never echo the raw URL.
- After stripping all trailing `/`, the request URL is always `${baseUrl}/chat/completions`.
- The module **does not append `/v1` automatically**: `baseUrl` should normally include the provider prefix (for example `https://api.example.com/v1` or `https://gateway.example.com/openai/v1`).

## Requests and responses

Default request headers are `content-type: application/json`, `authorization: Bearer ${apiKey}` and `accept` (`text/event-stream` for streaming, `application/json` otherwise); matching keys in `headers` (case-insensitive) override the defaults.

The request body is `{ model, messages, stream, ...(temperature !== undefined && { temperature }), ...(maxTokens !== undefined && { max_tokens: maxTokens }), ...extra }`. `messages` is passed through with shallow validation only: it must be a non-empty array whose items have string `role` and `content`. `extra` supplies extension fields (for example `stream_options`, `response_format`, `tools`, `user`) but must not contain the reserved fields `model`, `messages`, `stream`, `temperature` or `max_tokens`: any reserved field raises a `code: "config"`, `retryable: false` error before the request is sent, naming only the fields and never echoing their values.

- Non-streaming `chat(request)`: always sends `stream: false`. Parses `choices[0].message.content` (missing or `null` becomes an empty string), maps `finish_reason` to `finishReason`, returns `model` as-is, and maps `usage.prompt_tokens` / `completion_tokens` / `total_tokens` to `promptTokens` / `completionTokens` / `totalTokens` (missing fields are omitted). A missing or non-array `choices` is a `parse` error.
- Streaming `chatStream(request, onDelta)`: always sends `stream: true`. Uses incremental `TextDecoder` decoding and SSE parsing: events end at a blank line; `\r\n`, `\n` and `\r` line endings, cross-chunk boundaries, multi-line `data:`, comment lines `:`, ignored `event:`/`id:`/`retry:`, BOM and `data: [DONE]` are supported. Each JSON chunk reads `choices[0].delta.content`; only a non-empty string is forwarded to `onDelta` in order and accumulated into the final `content`. Empty `choices`, missing `content` and `content: null` are tolerated. `finish_reason`, `model` and the last `usage` object are included in the final response; a stream that ends normally without `[DONE]` is treated as complete; after `[DONE]` the reader is cancelled on a best-effort basis to release the underlying connection and later data is not read, with a 20ms cap so a never-settling `cancel()` cannot block the return. Cancellation is checked around every event: if `onDelta` triggers a caller abort, later events in the same chunk are not processed, `onDelta` is not called again, no further content is accumulated, reading stops immediately and `code: "aborted"` is thrown. If `onDelta` throws, the stream is aborted and cancelled and a readable `code: "aborted"` error is propagated with both message and cause chain redacted.

## Timeouts, cancellation and retries

- Non-streaming: each attempt has its own `AbortController` and timer; the timeout covers sending the request and reading the response body, then throws `code: "timeout"`.
- Streaming: `timeoutMs` is an idle timeout that starts with the request and resets on every received chunk; expiry aborts and throws `code: "timeout"`.
- Caller `request.signal` already aborted or aborted mid-call: the request is aborted immediately with `code: "aborted"` and never retried. Module `dispose()` also aborts all in-flight requests and rejects later calls.
- Retry backoff waits race the caller `AbortSignal` and module `dispose()`: aborting or disposing during a wait (even when `sleepImpl` never resolves) ends the wait immediately, throws the corresponding `code: "aborted"` error, cleans up listeners and timers, and starts neither another attempt nor another HTTP request. If the module is disposed after a normal wait, no retry is started either.
- Retry scope: the whole non-streaming attempt; for streaming only connection failures, timeouts and retryable HTTP statuses before a successful response header is received and body consumption begins. Once a successful response starts streaming (regardless of whether `onDelta` has fired), later parse or network errors are not retried.
- Retryable: network errors (`fetch` throws, such as `TypeError`), timeouts, HTTP `408`, `409`, `425`, `429` and `5xx`.
- Not retried: `400`, `401`, `403`, `404`, `422` and other 4xx, configuration errors, parse errors, `onDelta` callback errors, caller aborts and module disposal aborts.
- Delay: a parseable `Retry-After` header (delay-seconds or an RFC 9110-shaped HTTP-date; malformed values are treated as absent) takes priority and is clamped to `retryMaxDelayMs`; otherwise `min(retryMaxDelayMs, retryBaseDelayMs * 2^attempt)` is used. Waiting goes through `sleepImpl`.
- When retries are exhausted or the error is not retryable, the last readable error is thrown; exhausted messages include `(after N attempts)` and the error carries `attempts`.

## Error classification

`OpenAiCompatibleError` exposes `code`, optional `status`, `retryable` and optional `attempts`. Messages start with `ai-provider-openai-compatible:`, include the HTTP status and a provider summary truncated to 300 characters (preferring `error.message`, then raw text), and are redacted before truncation. Redaction covers the configured `apiKey`, sensitive header values from `headers`, `Bearer ...`/`Basic ...`/`sk-...` shapes, `?api_key=`/`&key=` query parameters and `api_key=`/`apikey=`/`token=`/`secret=` key-value forms; `response.statusText`, in-stream error objects, malformed JSON chunks and `onDelta` thrown messages all pass through the same redaction. Every outward error's `cause` chain is replaced with detached, layer-by-layer redacted copies so original secret-bearing error objects are never retained.

| `code` | Trigger | `retryable` | `status` |
|---|---|---|---|
| `config` | Invalid configuration or request parameters (including `baseUrl` query/fragment markers and reserved `extra` fields) | `false` | — |
| `aborted` | Caller abort, module disposal abort, or `onDelta` callback failure | `false` | — |
| `timeout` | Whole-request timeout or stream idle timeout | `true` | — |
| `network` | `fetch` or response body read throws a network error | `true` | — |
| `http` | Non-2xx response | `true` for `408/409/425/429/5xx`, otherwise `false` | HTTP status |
| `parse` | Non-JSON response, missing `choices` array, malformed SSE JSON chunk, or in-stream error object | `false` | — |

## Example

```ts
import { createContext } from "@roost/kernel";
import { openAiCompatibleModule } from "@roost/ai-provider-openai-compatible";
import type { AiChatService } from "@roost/sdk";

const ctx = createContext();
ctx.plugin(openAiCompatibleModule, {
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test-not-real", // illustrative only; use a real key in production
  model: "example-model",
  timeoutMs: 60000,
});

const chat = ctx.get<AiChatService>("ai.chat@1");
const reply = await chat.chat({
  messages: [{ role: "user", content: "Hello" }],
});

const streamed = await chat.chatStream(
  { messages: [{ role: "user", content: "Tell me a joke" }] },
  (delta) => process.stdout.write(delta),
);
```

## Failure conditions and non-goals

- Failure conditions: missing or invalid configuration, `baseUrl` with a query/fragment marker, reserved fields in `extra`, non-2xx provider responses, non-JSON responses or missing `choices` array, malformed JSON stream chunks, unreachable network, timeout expiry, caller abort, or a disposed module. All of them throw an `OpenAiCompatibleError` with a specific `code`.
- Not implemented: tool calling (function calling), multimodal content parts, MCP, routing/multi-model pools and fallback chains, billing ledger, automatic `stream_options` injection, UI or panel configuration, and integration tests against real networks or keys.
