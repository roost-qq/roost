// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createOpenAiCompatibleService, redactText, truncateSummary } from "../src/index.ts";
import { API_KEY, baseConfig, jsonResponse, textResponse } from "./helpers.mjs";

test("cause error names are allow-listed and cannot carry secrets", async () => {
  const service = createOpenAiCompatibleService(
    baseConfig({
      headers: { "x-api-key": "hid-123" },
      maxRetries: 0,
      fetchImpl: async () => {
        const inner = new Error("inner hid-123");
        inner.name = "EvilType sk-fake-key-9999";
        const middle = new TypeError("middle", { cause: inner });
        throw new Error("outer", { cause: middle });
      },
    }),
  );
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "network");
      assert.equal(error.cause.name, "OpenAiCompatibleError");
      assert.equal(error.cause.cause.name, "Error");
      assert.equal(error.cause.cause.cause.name, "TypeError");
      assert.equal(error.cause.cause.cause.cause.name, "Error");
      let node = error;
      while (node) {
        assert.equal(String(node.name).includes("sk-fake-key"), false, `name: ${node.name}`);
        node = node.cause;
      }
      return true;
    },
  );
});

test("redactText covers quoted JSON credential keys and quoted values", () => {
  assert.equal(redactText('{"password":"hunter2"}', []), '{"password":"***"}');
  assert.equal(redactText('{"password": "hunter2!"}', []), '{"password": "***"}');
  assert.equal(redactText('{"apiKey":"abc","model":"x"}', []), '{"apiKey":"***","model":"x"}');
  assert.equal(redactText("{'token':'abc'}", []), "{'token':'***'}");
  assert.equal(redactText('{"token":"a\\"b"}', []), '{"token":"***"}');
  assert.equal(redactText('{"key": "abc123"}', []), '{"key": "***"}');
  assert.equal(redactText('{"note":"password is not a key here"}', []), '{"note":"password is not a key here"}');
});

test("redactText covers Cookie values including continuation fields", () => {
  assert.equal(redactText("Cookie: session=abc; token=xyz; foo=bar", []), "Cookie: ***");
  assert.equal(redactText("cookie=abc; path=/; HttpOnly", []), "cookie=***");
  assert.equal(redactText('{"cookie":"a=b; c=d","model":"x"}', []), '{"cookie":"***","model":"x"}');
});

/** Patch global timers for the duration of `run`, exposing still-pending ones. */
async function withPatchedTimers(run) {
  const originals = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const pendingTimers = new Set();
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const timer = originals.setTimeout(fn, ms, ...rest);
    pendingTimers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    pendingTimers.delete(timer);
    return originals.clearTimeout(timer);
  };
  try {
    return await run({ originals, pendingTimers });
  } finally {
    globalThis.setTimeout = originals.setTimeout;
    globalThis.clearTimeout = originals.clearTimeout;
  }
}

async function backoffTimerScenario(triggerCancel, expectedMessage) {
  return withPatchedTimers(async ({ originals, pendingTimers }) => {
    const controller = new AbortController();
    let fetchCalls = 0;
    const service = createOpenAiCompatibleService(
      baseConfig({
        fetchImpl: async () => {
          fetchCalls += 1;
          return textResponse("unavailable", 503);
        },
        maxRetries: 2,
        retryBaseDelayMs: 1800,
        sleepImpl: undefined,
        timeoutMs: 5000,
      }),
    );
    const request = service.chat({ messages: [{ role: "user", content: "hi" }], signal: controller.signal });
    await new Promise((resolve) => originals.setTimeout(resolve, 30));
    triggerCancel({ controller, service });
    await assert.rejects(request, (error) => {
      assert.equal(error.code, "aborted");
      assert.match(error.message, expectedMessage);
      return true;
    });
    assert.equal(fetchCalls, 1);
    assert.equal(pendingTimers.size, 0);
  });
}

test("dispose during default retry backoff clears the pending sleep timer", () =>
  backoffTimerScenario(({ service }) => service.dispose(), /provider disposed/));

test("caller abort during default retry backoff clears the pending sleep timer", () =>
  backoffTimerScenario(({ controller }) => controller.abort(), /request aborted by caller/));

test("default retry backoff still retries and completes when not cancelled", async () => {
  let calls = 0;
  const service = createOpenAiCompatibleService(
    baseConfig({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return textResponse("unavailable", 503);
        return jsonResponse({ choices: [{ message: { content: "ok" } }] });
      },
      maxRetries: 2,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 20,
      sleepImpl: undefined,
    }),
  );
  const response = await service.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.content, "ok");
  assert.equal(calls, 2);
  service.dispose();
});

test("truncateSummary cuts at safe Unicode boundaries", () => {
  const text = `${"a".repeat(296)}${"😀".repeat(4)}`;
  const out = truncateSummary(text);
  assert.ok(out.length <= 300, `length ${out.length}`);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), false, "lone high surrogate");
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), false, "lone low surrogate");
  assert.ok(out.endsWith("..."));
});
