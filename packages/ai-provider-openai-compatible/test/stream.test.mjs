// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  OpenAiCompatibleError,
  SseParser,
  createOpenAiCompatibleService,
} from "../src/index.ts";
import {
  API_KEY,
  baseConfig,
  controllableStream,
  jsonResponse,
  sseData,
  sseResponse,
  textResponse,
} from "./helpers.mjs";

test("SseParser handles BOM, comments, CR/CRLF/LF, multiline data, ignored fields and trailing events", () => {
  const events = [];
  const parser = new SseParser((data) => events.push(data));
  parser.feed("\uFEFF: keep-alive\r");
  parser.feed("\n");
  parser.feed("event: message\rid: 7\rdata: line1\rdata: line2\r\r");
  parser.feed("data:no-space\n\n");
  parser.feed("retry: 1000\n\n");
  parser.feed("data: tail-without-blank-line");
  parser.end();
  assert.deepEqual(events, ["line1\nline2", "no-space", "tail-without-blank-line"]);
});

test("chatStream parses chunked SSE with CRLF, multiline data, empty choices and [DONE]", async () => {
  const chunks = [
    "\uFEFF: comment line\r\n\r\n",
    "event: message\r\ndata: {\"model\":\"stream-model\",\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\r\n\r\n",
    "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\r\n\r\ndata: {\"choices\":[]}\r\n\r\n",
    "data: {\"choices\":[{\"delta\":{\"content\":null}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"lo\"}",
    ",\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_tokens\":6}}\r\n",
    "\r\ndata: {\"choices\":[{\"delta\":\ndata: {\"content\":\" world\"}}]}\n\n",
    "data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\ndata: [DONE]\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"ignored\"}}]}\n\n",
  ];
  let observed;
  const fetchImpl = async (url, init) => {
    observed = { url, init, body: JSON.parse(init.body) };
    return sseResponse(chunks);
  };
  const service = createOpenAiCompatibleService(baseConfig({ fetchImpl, temperature: 0.1, maxTokens: 32 }));
  const deltas = [];
  const response = await service.chatStream(
    { messages: [{ role: "user", content: "hi" }] },
    (delta) => deltas.push(delta),
  );
  assert.equal(observed.url, "https://llm.example.test/v1/chat/completions");
  assert.equal(observed.init.headers.accept, "text/event-stream");
  assert.equal(observed.body.stream, true);
  assert.equal(observed.body.model, "gpt-test");
  assert.equal(observed.body.temperature, 0.1);
  assert.equal(observed.body.max_tokens, 32);
  assert.deepEqual(deltas, ["Hel", "lo", " world", "!"]);
  assert.deepEqual(response, {
    content: "Hello world!",
    finishReason: "stop",
    model: "stream-model",
    usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
  });
});

test("chatStream completes normally when the server omits [DONE]", async () => {
  const chunks = [
    sseData({ choices: [{ delta: { content: "a" } }] }),
    sseData({ choices: [{ delta: { content: "b" }, finish_reason: "length" }] }),
  ];
  const service = createOpenAiCompatibleService(
    baseConfig({ fetchImpl: async () => sseResponse(chunks) }),
  );
  const deltas = [];
  const response = await service.chatStream(
    { messages: [{ role: "user", content: "hi" }] },
    (delta) => deltas.push(delta),
  );
  assert.deepEqual(deltas, ["a", "b"]);
  assert.deepEqual(response, { content: "ab", finishReason: "length" });
});

test("chatStream rejects with parse errors on malformed SSE JSON without retrying", async () => {
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return sseResponse(["data: {not-json}\n\n"]);
      },
      maxRetries: 2,
    }),
  );
  await assert.rejects(
    () =>
      service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "parse");
      assert.equal(error.retryable, false);
      assert.match(error.message, /invalid JSON in stream event/);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("stream error events redact quoted JSON credentials", async () => {
  const payload = JSON.stringify({ error: { message: 'auth failed {"password":"hunter2"}' } });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => sseResponse([`data: ${payload}\n\n`]),
      maxRetries: 0,
    }),
  );
  await assert.rejects(
    () => service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "parse");
      assert.match(error.message, /stream error/);
      assert.equal(error.message.includes("hunter2"), false);
      assert.match(error.message, /"password":"\*\*\*"/);
      return true;
    },
  );
});

test("chatStream retries before the response stream starts and reports HTTP errors", async () => {
  const sleeps = [];
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return jsonResponse({ error: { message: "try later" } }, 429, { "retry-after": "1" });
        return sseResponse([sseData({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }), "data: [DONE]\n\n"]);
      },
      maxRetries: 2,
      retryBaseDelayMs: 50,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  const deltas = [];
  const response = await service.chatStream(
    { messages: [{ role: "user", content: "hi" }] },
    (delta) => deltas.push(delta),
  );
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
  assert.deepEqual(deltas, ["ok"]);
  assert.deepEqual(response, { content: "ok", finishReason: "stop" });
});

test("chatStream does not retry after the stream has started", async () => {
  const sleeps = [];
  let calls = 0;
  const ctl = controllableStream();
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        const response = new Response(ctl.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        setTimeout(() => ctl.error(new Error("socket reset")), 5);
        return response;
      },
      maxRetries: 2,
      retryBaseDelayMs: 10,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );
  await assert.rejects(
    () => service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "network");
      assert.equal(error.retryable, true);
      assert.equal(error.attempts, 1);
      assert.match(error.message, /socket reset/);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test("chatStream enforces an idle timeout and resets it on each chunk", async () => {
  const ctl = controllableStream();
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return new Response(ctl.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
      timeoutMs: 30,
      maxRetries: 2,
    }),
  );
  const deltas = [];
  const pending = service.chatStream({ messages: [{ role: "user", content: "hi" }] }, (delta) => {
    deltas.push(delta);
  });
  setTimeout(() => ctl.enqueue(sseData({ choices: [{ delta: { content: "Hi" } }] })), 15);
  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof OpenAiCompatibleError);
    assert.equal(error.code, "timeout");
    assert.equal(error.retryable, true);
    assert.equal(error.attempts, 1);
    assert.match(error.message, /stream idle timeout after 30ms/);
    return true;
  });
  assert.deepEqual(deltas, ["Hi"]);
  assert.equal(calls, 1);
  assert.equal(ctl.state.canceled, true);
});

test("chatStream rejects immediately when the caller signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return sseResponse(["data: [DONE]\n\n"]);
      },
    }),
  );
  await assert.rejects(
    () =>
      service.chatStream(
        { messages: [{ role: "user", content: "hi" }], signal: controller.signal },
        () => {},
      ),
    (error) => {
      assert.equal(error.code, "aborted");
      assert.equal(error.retryable, false);
      return true;
    },
  );
  assert.equal(calls, 0);
});

test("chatStream aborts the stream and propagates onDelta failures", async () => {
  const ctl = controllableStream();
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        ctl.enqueue(sseData({ choices: [{ delta: { content: "A" } }] }));
        ctl.enqueue(sseData({ choices: [{ delta: { content: "B" } }] }));
        return new Response(ctl.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
      maxRetries: 2,
    }),
  );
  const deltas = [];
  await assert.rejects(
    () =>
      service.chatStream({ messages: [{ role: "user", content: "hi" }] }, (delta) => {
        deltas.push(delta);
        throw new Error("consumer boom");
      }),
    (error) => {
      assert.ok(error instanceof OpenAiCompatibleError);
      assert.equal(error.code, "aborted");
      assert.equal(error.retryable, false);
      assert.match(error.message, /onDelta callback failed: consumer boom/);
      return true;
    },
  );
  assert.deepEqual(deltas, ["A"]);
  assert.equal(calls, 1);
  assert.equal(ctl.state.canceled, true);
});

test("chatStream surfaces provider error bodies and redacts the API key", async () => {
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => textResponse(`upstream rejected key ${API_KEY}`, 403),
    }),
  );
  await assert.rejects(
    () => service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "http");
      assert.equal(error.status, 403);
      assert.equal(error.retryable, false);
      assert.equal(error.message.includes(API_KEY), false);
      assert.match(error.message, /HTTP 403/);
      return true;
    },
  );
});

test("SseParser handles empty feeds, colon-less data lines and split CRLF", () => {
  const events = [];
  const parser = new SseParser((data) => events.push(data));
  parser.feed("");
  parser.feed("data\r\ndata: value\r");
  parser.feed("\n\r\n");
  parser.feed("data: split\r");
  parser.feed("\ndata: tail\r\r");
  parser.end();
  assert.deepEqual(events, ["\nvalue", "split\ntail"]);
});

test("chatStream reports redacted stream error objects and non-Error onDelta failures", async () => {
  const errorStream = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => sseResponse(['data: {"error":{"message":"bad key sk-leaked12345"}}\n\n']),
    }),
  );
  await assert.rejects(
    () => errorStream.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "parse");
      assert.equal(error.retryable, false);
      assert.match(error.message, /stream error: bad key sk-\*\*\*/);
      assert.equal(error.message.includes("sk-leaked12345"), false);
      return true;
    },
  );
  const ctl = controllableStream();
  const failing = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        ctl.enqueue(sseData({ choices: [{ delta: { content: "A" } }] }));
        return new Response(ctl.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }),
  );
  await assert.rejects(
    () =>
      failing.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {
        throw "plain failure";
      }),
    (error) => {
      assert.equal(error.code, "aborted");
      assert.match(error.message, /onDelta callback failed: plain failure/);
      return true;
    },
  );
  assert.equal(ctl.state.canceled, true);
});

test("chatStream cancels the reader once [DONE] is received before the body ends", async () => {
  const ctl = controllableStream();
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        ctl.enqueue(sseData({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }));
        ctl.enqueue("data: [DONE]\n\n");
        ctl.enqueue(sseData({ choices: [{ delta: { content: "late" } }] }));
        return new Response(ctl.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }),
  );
  const deltas = [];
  const response = await service.chatStream({ messages: [{ role: "user", content: "hi" }] }, (delta) => {
    deltas.push(delta);
  });
  assert.deepEqual(deltas, ["ok"]);
  assert.deepEqual(response, { content: "ok", finishReason: "stop" });
  assert.equal(ctl.state.canceled, true);
});

test("chatStream parses a response without a body stream via response.text()", async () => {
  const responseLike = {
    ok: true,
    status: 200,
    body: null,
    text: async () =>
      `${sseData({ model: "m", choices: [{ delta: { content: "x" }, finish_reason: "stop" }] })}data: [DONE]\n\n`,
  };
  const service = createOpenAiCompatibleService(baseConfig({ fetchImpl: async () => responseLike }));
  const deltas = [];
  const response = await service.chatStream({ messages: [{ role: "user", content: "hi" }] }, (delta) => {
    deltas.push(delta);
  });
  assert.deepEqual(deltas, ["x"]);
  assert.deepEqual(response, { content: "x", finishReason: "stop", model: "m" });
});

function errorChainMessages(error) {
  const messages = [];
  for (let current = error; current; current = current.cause) {
    if (typeof current.message !== "string") continue;
    messages.push(current.message);
    if (messages.length >= 10) break;
  }
  return messages;
}

test("aborting inside onDelta stops later events in the same chunk and rejects aborted", async () => {
  const controller = new AbortController();
  const chunk = `${sseData({ choices: [{ delta: { content: "A" } }] })}${sseData({ choices: [{ delta: { content: "B" } }] })}`;
  const encoder = new TextEncoder();
  let reads = 0;
  let cancels = 0;
  const reader = {
    read: async () => {
      reads += 1;
      return { done: false, value: encoder.encode(chunk) };
    },
    cancel: async () => {
      cancels += 1;
    },
  };
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        return { ok: true, status: 200, body: { getReader: () => reader } };
      },
      maxRetries: 2,
    }),
  );
  const deltas = [];
  await assert.rejects(
    () =>
      service.chatStream({ messages: [{ role: "user", content: "hi" }], signal: controller.signal }, (delta) => {
        deltas.push(delta);
        if (delta === "A") controller.abort();
      }),
    (error) => {
      assert.ok(error instanceof OpenAiCompatibleError);
      assert.equal(error.code, "aborted");
      assert.equal(error.retryable, false);
      assert.equal(error.attempts, 1);
      return true;
    },
  );
  assert.deepEqual(deltas, ["A"]);
  assert.equal(reads, 1);
  assert.equal(cancels, 1);
  assert.equal(calls, 1);
});

test("onDelta failures redact secrets in messages and sanitized causes", async () => {
  const ctl = controllableStream();
  const service = createOpenAiCompatibleService(
    baseConfig({
      headers: { "x-api-key": "hid-999" },
      fetchImpl: async () => {
        ctl.enqueue(sseData({ choices: [{ delta: { content: "A" } }] }));
        return new Response(ctl.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }),
  );
  await assert.rejects(
    () =>
      service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {
        throw new Error(`consumer failed for ${API_KEY} hid-999`, { cause: new Error(`nested ${API_KEY}`) });
      }),
    (error) => {
      assert.equal(error.code, "aborted");
      assert.match(error.message, /onDelta callback failed: consumer failed for \*\*\* \*\*\*/);
      for (const text of errorChainMessages(error)) {
        assert.equal(text.includes(API_KEY), false, text);
        assert.equal(text.includes("hid-999"), false, text);
      }
      return true;
    },
  );
});

test("stream error objects redact custom header values", async () => {
  const service = createOpenAiCompatibleService(
    baseConfig({
      headers: { "x-auth-token": "hid-777" },
      fetchImpl: async () => sseResponse([`data: ${JSON.stringify({ error: { message: "bad hid-777 and Basic abc" } })}\n\n`]),
    }),
  );
  await assert.rejects(
    () => service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "parse");
      assert.match(error.message, /stream error: bad \*\*\* and Basic \*\*\*/);
      assert.equal(error.message.includes("hid-777"), false);
      assert.equal(error.message.includes("Basic abc"), false);
      return true;
    },
  );
});

test("[DONE] resolves quickly when reader.cancel never settles", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(encoder.encode(sseData({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })));
      streamController.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () =>
        new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    }),
  );
  const deltas = [];
  const started = Date.now();
  const response = await service.chatStream({ messages: [{ role: "user", content: "hi" }] }, (delta) => {
    deltas.push(delta);
  });
  assert.ok(Date.now() - started < 200);
  assert.deepEqual(deltas, ["ok"]);
  assert.deepEqual(response, { content: "ok", finishReason: "stop" });
});

test("error path rejects quickly when reader.cancel never settles", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(encoder.encode("data: {not-json}\n\n"));
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () =>
        new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    }),
  );
  const started = Date.now();
  await assert.rejects(
    () => service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {}),
    (error) => {
      assert.equal(error.code, "parse");
      assert.match(error.message, /invalid JSON in stream event/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 200);
});

test("rejected reader.cancel is swallowed on normal [DONE] completion", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(encoder.encode(sseData({ choices: [{ delta: { content: "ok" } }] })));
      streamController.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
    cancel() {
      return Promise.reject(new Error("cancel boom"));
    },
  });
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () =>
        new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    }),
  );
  const response = await service.chatStream({ messages: [{ role: "user", content: "hi" }] }, () => {});
  assert.deepEqual(response, { content: "ok" });
});
