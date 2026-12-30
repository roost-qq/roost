// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { OpenAiCompatibleError, createOpenAiCompatibleService } from "../src/index.ts";
import { baseConfig, jsonResponse } from "./helpers.mjs";

function captureFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    return responder(calls.length, { url, init });
  };
  return { calls, fetchImpl };
}

test("allowed extra fields pass through with top-level parameters intact", async () => {
  const { calls, fetchImpl } = captureFetch(() => jsonResponse({ choices: [{ message: { content: "ok" } }] }));
  const service = createOpenAiCompatibleService(baseConfig({ fetchImpl, temperature: 0.2, maxTokens: 16 }));
  const extra = { stream_options: { include_usage: true }, user: "u", response_format: { type: "json_object" }, tools: [] };
  await service.chat({ messages: [{ role: "user", content: "hi" }], model: "override-model", extra });
  assert.deepEqual(calls[0].body, {
    model: "override-model",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
    temperature: 0.2,
    max_tokens: 16,
    stream_options: { include_usage: true },
    user: "u",
    response_format: { type: "json_object" },
    tools: [],
  });

  const streamBodies = [];
  const streamService = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async (_url, init) => {
        streamBodies.push(JSON.parse(init.body));
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    }),
  );
  const response = await streamService.chatStream(
    { messages: [{ role: "user", content: "hi" }], extra: { stream_options: { include_usage: true }, user: "u" } },
    () => {},
  );
  assert.equal(response.content, "ok");
  assert.equal(streamBodies[0].stream, true);
  assert.deepEqual(streamBodies[0].stream_options, { include_usage: true });
  assert.equal(streamBodies[0].user, "u");
});

test("baseUrl rejects any query or fragment marker without echoing the raw value", () => {
  const urls = [
    "https://api.example.com/v1?",
    "https://api.example.com/v1#",
    "https://api.example.com/v1?api_key=sk-secret-query",
    "https://api.example.com/v1#frag-sk-secret-fragment",
  ];
  for (const baseUrl of urls) {
    let fetchCalls = 0;
    assert.throws(
      () =>
        createOpenAiCompatibleService(
          baseConfig({
            baseUrl,
            fetchImpl: async () => {
              fetchCalls += 1;
              return jsonResponse({ choices: [] });
            },
          }),
        ),
      (error) => {
        assert.ok(error instanceof OpenAiCompatibleError);
        assert.equal(error.code, "config");
        assert.equal(error.retryable, false);
        assert.match(error.message, /baseUrl must not contain a query string or fragment/);
        assert.equal(error.message.includes(baseUrl), false);
        assert.equal(error.message.includes("sk-secret"), false);
        return true;
      },
    );
    assert.equal(fetchCalls, 0);
  }
});

test("baseUrl accepts standard URLs with path and port", async () => {
  for (const [baseUrl, expected] of [
    ["https://api.example.com/v1", "https://api.example.com/v1/chat/completions"],
    ["http://localhost:8080/openai/v1///", "http://localhost:8080/openai/v1/chat/completions"],
  ]) {
    const { calls, fetchImpl } = captureFetch(() => jsonResponse({ choices: [{ message: { content: "ok" } }] }));
    const service = createOpenAiCompatibleService(baseConfig({ baseUrl, fetchImpl }));
    const response = await service.chat({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(response.content, "ok");
    assert.equal(calls[0].url, expected);
  }
});
