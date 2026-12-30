// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  OpenAiCompatibleError,
  createOpenAiCompatibleService,
  isRetryableStatus,
  parseRetryAfterMs,
  redactText,
} from "../src/index.ts";
import { extractErrorSummary, summarizeErrorValueForStream } from "../src/errors.ts";
import { API_KEY, baseConfig, jsonResponse, textResponse } from "./helpers.mjs";

function captureFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    return responder(calls.length, { url, init });
  };
  return { calls, fetchImpl };
}

function errorChainMessages(error) {
  const messages = [];
  for (let current = error; current; current = current.cause) {
    if (typeof current.message !== "string") continue;
    messages.push(current.message);
    if (messages.length >= 10) break;
  }
  return messages;
}

test("non-streaming chat sends the expected request and parses the response", async () => {
  const { calls, fetchImpl } = captureFetch(() =>
    jsonResponse({
      id: "chatcmpl-1",
      model: "gpt-test-001",
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
  );
  const service = createOpenAiCompatibleService(baseConfig({ fetchImpl, temperature: 0.2, maxTokens: 16 }));
  const messages = [{ role: "user", content: "hi" }];
  const response = await service.chat({ messages, extra: { top_p: 0.9 } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://llm.example.test/v1/chat/completions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${API_KEY}`);
  assert.equal(calls[0].init.headers.accept, "application/json");
  assert.deepEqual(calls[0].body, {
    model: "gpt-test",
    messages,
    stream: false,
    temperature: 0.2,
    max_tokens: 16,
    top_p: 0.9,
  });
  assert.deepEqual(response, {
    content: "hello",
    finishReason: "stop",
    model: "gpt-test-001",
    usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
  });
  service.dispose();
});

test("baseUrl trailing slashes are normalized and custom headers append or override defaults", async () => {
  const { calls, fetchImpl } = captureFetch(() =>
    jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
  );
  const service = createOpenAiCompatibleService(
    baseConfig({
      baseUrl: "https://llm.example.test/v1///",
      model: "default-model",
      headers: { "X-Trace": "trace-1", "Content-Type": "application/json; charset=utf-8" },
      fetchImpl,
    }),
  );
  const response = await service.chat({
    messages: [{ role: "system", content: "be brief" }, { role: "user", content: "ping" }],
    model: "override-model",
  });
  assert.equal(calls[0].url, "https://llm.example.test/v1/chat/completions");
  assert.equal(calls[0].body.model, "override-model");
  assert.equal(calls[0].init.headers["X-Trace"], "trace-1");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json; charset=utf-8");
  assert.equal(calls[0].init.headers["content-type"], undefined);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${API_KEY}`);
  assert.equal(response.content, "ok");
  assert.equal(response.finishReason, "stop");
  assert.equal(response.model, undefined);
  assert.equal(response.usage, undefined);
});

test("non-streaming timeout aborts the request with a readable timeout error", async () => {
  let observedSignal;
  const fetchImpl = async (_url, init) => {
    observedSignal = init.signal;
    return new Promise(() => {});
  };
  const service = createOpenAiCompatibleService(baseConfig({ fetchImpl, timeoutMs: 20, maxRetries: 0 }));
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.ok(error instanceof OpenAiCompatibleError);
      assert.equal(error.code, "timeout");
      assert.equal(error.retryable, true);
      assert.equal(error.attempts, 1);
      assert.match(error.message, /request timed out after 20ms/);
      return true;
    },
  );
  assert.equal(observedSignal.aborted, true);
});

test("caller abort rejects with aborted and does not retry", async () => {
  const controller = new AbortController();
  controller.abort();
  let fetchCalls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ choices: [] });
      },
      maxRetries: 2,
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }], signal: controller.signal }),
    (error) => {
      assert.equal(error.code, "aborted");
      assert.equal(error.retryable, false);
      assert.match(error.message, /request aborted/);
      return true;
    },
  );
  assert.equal(fetchCalls, 0);
});

test("caller abort during an in-flight request aborts it without retry", async () => {
  const controller = new AbortController();
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  let observedSignal;
  let fetchCalls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async (_url, init) => {
        fetchCalls += 1;
        observedSignal = init.signal;
        started();
        return new Promise(() => {});
      },
      timeoutMs: 5000,
      maxRetries: 2,
    }),
  );
  const pending = service.chat({ messages: [{ role: "user", content: "hi" }], signal: controller.signal });
  await startedPromise;
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "aborted");
    assert.equal(error.retryable, false);
    assert.equal(error.attempts, 1);
    return true;
  });
  assert.equal(fetchCalls, 1);
  assert.equal(observedSignal.aborted, true);
});

test("retries retryable HTTP statuses with Retry-After priority and exponential backoff", async () => {
  const now = 1_700_000_000_000;
  const sleeps = [];
  const { calls, fetchImpl } = captureFetch((call) => {
    if (call === 1) {
      return jsonResponse({ error: { message: "slow down" } }, 429, { "retry-after": "2" });
    }
    if (call === 2) {
      return textResponse("unavailable", 503, { "retry-after": new Date(now + 3000).toUTCString() });
    }
    if (call === 3) {
      return jsonResponse({ error: { message: "boom" } }, 500);
    }
    return jsonResponse({ choices: [{ message: { content: "finally" }, finish_reason: "stop" }] });
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl,
      now: () => now,
      maxRetries: 3,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 5000,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  const response = await service.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.content, "finally");
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [2000, 3000, 400]);
});

test("Retry-After waits are clamped to retryMaxDelayMs", async () => {
  const sleeps = [];
  const { calls, fetchImpl } = captureFetch((call) => {
    if (call === 1) return textResponse("limited", 429, { "retry-after": "120" });
    return jsonResponse({ choices: [{ message: { content: "ok" } }] });
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl,
      maxRetries: 1,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 500,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  const response = await service.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.content, "ok");
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [500]);
});

test("exhausted retries throw the last readable error with attempt count", async () => {
  const sleeps = [];
  const { calls, fetchImpl } = captureFetch(() =>
    jsonResponse({ error: { message: "rate limited" } }, 429, { "retry-after": "0" }),
  );
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 10,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "http");
      assert.equal(error.status, 429);
      assert.equal(error.retryable, true);
      assert.equal(error.attempts, 3);
      assert.match(error.message, /HTTP 429/);
      assert.match(error.message, /rate limited/);
      assert.match(error.message, /after 3 attempts/);
      return true;
    },
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [0, 0]);
});

test("400 and 401 are not retried and error messages redact the API key", async () => {
  const sleeps = [];
  let fetchCalls = 0;
  const badRequest = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ error: { message: `bad request for key ${API_KEY}` } }, 400);
      },
      maxRetries: 2,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  await assert.rejects(
    () => badRequest.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "http");
      assert.equal(error.status, 400);
      assert.equal(error.retryable, false);
      assert.equal(error.attempts, 1);
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /bad request for key \*\*\*/);
      assert.equal(error.message.includes(API_KEY), false);
      return true;
    },
  );
  assert.equal(fetchCalls, 1);
  assert.deepEqual(sleeps, []);

  let unauthorizedCalls = 0;
  const unauthorized = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        unauthorizedCalls += 1;
        return textResponse(`invalid api key: ${API_KEY}`, 401);
      },
    }),
  );
  await assert.rejects(
    () => unauthorized.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "http");
      assert.equal(error.status, 401);
      assert.equal(error.retryable, false);
      assert.equal(unauthorizedCalls, 1);
      assert.match(error.message, /HTTP 401/);
      assert.equal(error.message.includes(API_KEY), false);
      assert.match(error.message, /invalid api key: \*\*\*/);
      return true;
    },
  );
  assert.equal(unauthorizedCalls, 1);
});

test("long provider error bodies are redacted and truncated to a bounded summary", async () => {
  const longMessage = `${"x".repeat(400)} ${API_KEY}`;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => jsonResponse({ error: { message: longMessage } }, 422),
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.retryable, false);
      assert.equal(error.message.includes(API_KEY), false);
      assert.ok(error.message.length < 380, `message length ${error.message.length}`);
      return true;
    },
  );
});

test("network failures are classified as network errors and retried", async () => {
  const sleeps = [];
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) throw new TypeError("fetch failed");
        return jsonResponse({ choices: [{ message: { content: "recovered" } }] });
      },
      maxRetries: 2,
      retryBaseDelayMs: 10,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  const response = await service.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.content, "recovered");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [10, 20]);

  const alwaysFail = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        throw new TypeError("connection refused");
      },
      maxRetries: 1,
      retryBaseDelayMs: 5,
      sleepImpl: async () => {},
    }),
  );
  await assert.rejects(
    () => alwaysFail.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "network");
      assert.equal(error.retryable, true);
      assert.equal(error.attempts, 2);
      assert.match(error.message, /network error: connection refused/);
      assert.match(error.message, /after 2 attempts/);
      return true;
    },
  );
});

test("invalid JSON and missing or malformed choices produce parse errors", async () => {
  let calls = 0;
  const invalidJson = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return textResponse("not json", 200);
      },
    }),
  );
  await assert.rejects(
    () => invalidJson.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "parse");
      assert.equal(error.retryable, false);
      assert.match(error.message, /invalid response: body is not valid JSON/);
      assert.match(error.message, /not json/);
      return true;
    },
  );
  assert.equal(calls, 1);

  for (const body of [{ id: "no-choices" }, { choices: "nope" }]) {
    const service = createOpenAiCompatibleService(
      baseConfig({ fetchImpl: async () => jsonResponse(body, 200) }),
    );
    await assert.rejects(
      () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
      (error) => {
        assert.equal(error.code, "parse");
        assert.equal(error.retryable, false);
        assert.match(error.message, /missing choices array/);
        return true;
      },
    );
  }

  const nullContent = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () =>
        jsonResponse({ choices: [{ message: { role: "assistant", content: null }, finish_reason: null }] }),
    }),
  );
  const response = await nullContent.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(response, { content: "" });
});

test("invalid request bodies are rejected before any network call", async () => {
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ choices: [] });
      },
    }),
  );
  for (const request of [
    { messages: [] },
    { messages: [{ role: "user" }] },
    { messages: [{ role: "user", content: "hi" }], model: "" },
    { messages: [{ role: "user", content: "hi" }], temperature: Number.NaN },
    { messages: [{ role: "user", content: "hi" }], maxTokens: 0 },
    { messages: [{ role: "user", content: "hi" }], extra: "nope" },
  ]) {
    await assert.rejects(
      () => service.chat(request),
      (error) => {
        assert.equal(error.code, "config");
        assert.equal(error.retryable, false);
        return true;
      },
    );
  }
  assert.equal(calls, 0);
});

test("chatStream rejects a non-function onDelta before any network call", async () => {
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ choices: [] });
      },
    }),
  );
  await assert.rejects(
    () => service.chatStream({ messages: [{ role: "user", content: "hi" }] }, "not-a-function"),
    (error) => {
      assert.equal(error.code, "config");
      assert.equal(error.retryable, false);
      assert.match(error.message, /onDelta must be a function/);
      return true;
    },
  );
  assert.equal(calls, 0);
});

test("dispose during retry backoff stops further attempts", async () => {
  let calls = 0;
  let service;
  service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return textResponse("unavailable", 503);
      },
      maxRetries: 2,
      retryBaseDelayMs: 10,
      sleepImpl: async () => {
        service.dispose();
      },
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "aborted");
      assert.equal(error.retryable, false);
      assert.match(error.message, /provider disposed/);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("non-streaming HTTP errors fall back to an empty body when reading the error body fails", async () => {
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        statusText: "Bad Gateway",
        headers: new Headers(),
        text: async () => {
          throw new Error("body stream broken");
        },
      }),
      maxRetries: 0,
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "http");
      assert.equal(error.status, 502);
      assert.equal(error.retryable, true);
      assert.match(error.message, /HTTP 502 Bad Gateway: \(empty body\)/);
      return true;
    },
  );
});

test("error summary extraction and retry-after parsing cover edge cases", () => {
  assert.equal(extractErrorSummary(""), "(empty body)");
  assert.equal(extractErrorSummary('{"error":"flat"}'), "flat");
  assert.equal(extractErrorSummary('{"error":{"message":"nested"}}'), "nested");
  assert.equal(extractErrorSummary('{"message":"top"}'), "top");
  assert.equal(extractErrorSummary("plain text"), "plain text");
  assert.equal(extractErrorSummary('{"error":{"code":"x"}}'), '{"error":{"code":"x"}}');
  assert.equal(summarizeErrorValueForStream({}), "{}");
  assert.equal(summarizeErrorValueForStream([1, 2]), "[1,2]");
  assert.equal(summarizeErrorValueForStream({ error: "boom" }), "boom");
  assert.equal(parseRetryAfterMs(" 2 ", () => 0), 2000);
  assert.equal(parseRetryAfterMs("1.5", () => 0), 1500);
  assert.equal(parseRetryAfterMs("-1", () => 0), undefined);
  assert.equal(parseRetryAfterMs("soon", () => 0), undefined);
  assert.equal(parseRetryAfterMs("Wed, 21 Oct 2025 07:28:00 GMT", () => 0), 1761031680000);
  assert.equal(parseRetryAfterMs(null, () => 0), undefined);
  assert.equal(parseRetryAfterMs("", () => 0), undefined);
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfterMs(new Date(now - 1000).toUTCString(), () => now), 0);
  assert.equal(parseRetryAfterMs(new Date(now + 2500).toUTCString(), () => now), 2000);
  assert.equal(isRetryableStatus(408), true);
  assert.equal(isRetryableStatus(425), true);
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(404), false);
  assert.equal(redactText("key sk-abcdefgh1234 and Bearer abc.def", []), "key sk-*** and Bearer ***");
  assert.equal(redactText("secret a/b+c=", ["a/b+c="]), "secret ***");
});

test("redactText covers Basic, query and key-value credential shapes", () => {
  assert.equal(redactText("Authorization: Basic dXNlcjpwYXNz", []), "Authorization: ***");
  assert.equal(
    redactText("https://api.example.test/v1?api_key=abc123&key=def456&token=tok789", []),
    "https://api.example.test/v1?api_key=***&key=***&token=***",
  );
  assert.equal(
    redactText("api_key=abc apikey=def token=ghi secret=jkl password=mno", []),
    "api_key=*** apikey=*** token=*** secret=*** password=***",
  );
  assert.equal(redactText("custom hid-1 and Bearer hdr-tok", ["hdr-tok", "hid-1"]), "custom *** and Bearer ***");
});

test("HTTP errors redact statusText, nested body values and custom auth header values", async () => {
  const statusText = `Bad ${API_KEY} hid-123 Basic abc`;
  const body = JSON.stringify({ error: { details: { key: API_KEY, header: "hid-123", auth: "Basic abc" } } });
  const service = createOpenAiCompatibleService(
    baseConfig({
      headers: { "x-api-key": "hid-123", Authorization: "Basic abc", "x-trace": "trace-visible" },
      maxRetries: 0,
      fetchImpl: async () => new Response(body, { status: 400, statusText }),
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "http");
      assert.match(error.message, /HTTP 400/);
      for (const text of errorChainMessages(error)) {
        assert.equal(text.includes(API_KEY), false, text);
        assert.equal(text.includes("hid-123"), false, text);
        assert.equal(text.includes("Basic abc"), false, text);
      }
      return true;
    },
  );
});

test("network errors sanitize nested cause chains and non-Error causes", async () => {
  const service = createOpenAiCompatibleService(
    baseConfig({
      headers: { "x-api-key": "hid-123", Authorization: "Basic abc" },
      maxRetries: 0,
      fetchImpl: async () => {
        const deep = new Error(`deep ${API_KEY}`);
        const middle = new Error("middle hid-123", { cause: deep });
        throw new Error("outer Basic abc", { cause: middle });
      },
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "network");
      const messages = errorChainMessages(error);
      assert.ok(messages.length >= 4, `chain length ${messages.length}`);
      for (const text of messages) {
        assert.equal(text.includes(API_KEY), false, text);
        assert.equal(text.includes("hid-123"), false, text);
        assert.equal(text.includes("Basic abc"), false, text);
      }
      return true;
    },
  );

  const stringService = createOpenAiCompatibleService(
    baseConfig({
      headers: { "x-api-key": "hid-123" },
      maxRetries: 0,
      fetchImpl: async () => {
        throw "plain hid-123 failure";
      },
    }),
  );
  await assert.rejects(
    () => stringService.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "network");
      assert.match(error.cause.message, /plain \*\*\* failure/);
      assert.equal(error.cause.message.includes("hid-123"), false);
      return true;
    },
  );
});

test("caller abort during a non-resolving retry backoff rejects immediately without another fetch", async () => {
  const controller = new AbortController();
  let fetchCalls = 0;
  let sleepStarted;
  const sleepStartedPromise = new Promise((resolve) => {
    sleepStarted = resolve;
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        fetchCalls += 1;
        return textResponse("unavailable", 503);
      },
      maxRetries: 2,
      retryBaseDelayMs: 10,
      sleepImpl: () => {
        sleepStarted();
        return new Promise(() => {});
      },
    }),
  );
  const pending = service.chat({ messages: [{ role: "user", content: "hi" }], signal: controller.signal });
  await sleepStartedPromise;
  const started = Date.now();
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "aborted");
    assert.equal(error.retryable, false);
    assert.match(error.message, /request aborted by caller/);
    return true;
  });
  assert.ok(Date.now() - started < 200);
  assert.equal(fetchCalls, 1);
});

test("dispose during a non-resolving retry backoff rejects immediately", async () => {
  let fetchCalls = 0;
  let sleepStarted;
  const sleepStartedPromise = new Promise((resolve) => {
    sleepStarted = resolve;
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        fetchCalls += 1;
        return textResponse("unavailable", 503);
      },
      maxRetries: 2,
      retryBaseDelayMs: 10,
      sleepImpl: () => {
        sleepStarted();
        return new Promise(() => {});
      },
    }),
  );
  const pending = service.chat({ messages: [{ role: "user", content: "hi" }] });
  await sleepStartedPromise;
  const started = Date.now();
  service.dispose();
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "aborted");
    assert.equal(error.retryable, false);
    assert.match(error.message, /provider disposed/);
    return true;
  });
  assert.ok(Date.now() - started < 200);
  assert.equal(fetchCalls, 1);
});

test("extra reserved fields are rejected before fetch for chat and chatStream", async () => {
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ choices: [] });
      },
    }),
  );
  const cases = [
    { stream: false },
    { model: "reserved-value-xyz" },
    { messages: [] },
    { temperature: 0.1 },
    { max_tokens: 7 },
  ];
  for (const extra of cases) {
    const field = Object.keys(extra)[0];
    for (const invoke of [
      (request) => service.chat(request),
      (request) => service.chatStream(request, () => {}),
    ]) {
      await assert.rejects(
        () => invoke({ messages: [{ role: "user", content: "hi" }], extra }),
        (error) => {
          assert.equal(error.code, "config");
          assert.equal(error.retryable, false);
          assert.ok(error.message.includes(field), error.message);
          assert.equal(error.message.includes("reserved-value-xyz"), false);
          return true;
        },
      );
    }
  }
  assert.equal(calls, 0);
});
