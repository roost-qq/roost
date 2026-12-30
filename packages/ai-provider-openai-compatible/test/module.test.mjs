// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext } from "../../kernel/src/index.ts";
import { CONTRACTS, validateManifest } from "@roost/sdk";
import * as provider from "../src/index.ts";
import {
  OpenAiCompatibleError,
  SERVICE_NAME,
  createOpenAiCompatibleService,
  normalizeConfig,
  openAiCompatibleModule,
} from "../src/index.ts";
import { API_KEY, baseConfig, jsonResponse } from "./helpers.mjs";

const manifestUrl = new URL("../manifest.json", import.meta.url);

test("manifest passes validateManifest and declares ai-provider metadata", () => {
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
  const result = validateManifest(manifest);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(manifest.name, "ai-provider-openai-compatible");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.kind, "ai-provider");
  assert.equal(manifest.license, "MPL-2.0");
  assert.equal(manifest.api, 1);
  assert.equal(manifest.engines.kernel, "^0.1.0");
  assert.deepEqual(manifest.provides, ["ai.chat@1"]);
  assert.deepEqual(manifest.permissions, ["net"]);
  assert.equal(manifest.isolation, "in-process");
  assert.deepEqual(manifest.platforms, ["node", "dsh", "android", "ios"]);
  assert.deepEqual(manifest.maintainers, ["tdcq9594"]);
  assert.ok(manifest.budget.maxSrcLines <= 2000);
  assert.ok(manifest.budget.maxFiles <= 12);
  assert.ok(manifest.budget.maxExports <= 30);
});

test("package exports the public API with no default export", () => {
  assert.equal(typeof provider.createOpenAiCompatibleService, "function");
  assert.equal(typeof provider.OpenAiCompatibleClient, "function");
  assert.equal(typeof provider.OpenAiCompatibleError, "function");
  assert.equal(typeof provider.SseParser, "function");
  assert.equal(typeof provider.normalizeConfig, "function");
  assert.equal(typeof provider.openAiCompatibleModule, "object");
  assert.equal(openAiCompatibleModule.name, "ai-provider-openai-compatible");
  assert.equal(SERVICE_NAME, CONTRACTS.aiChat);
  assert.equal(SERVICE_NAME, "ai.chat@1");
  assert.equal(provider.default, undefined);
});

test("normalizeConfig applies defaults and normalizes baseUrl", () => {
  const resolved = normalizeConfig({
    baseUrl: "https://llm.example.test/v1/",
    apiKey: API_KEY,
    model: "m",
  });
  assert.equal(resolved.baseUrl, "https://llm.example.test/v1");
  assert.equal(resolved.timeoutMs, 60000);
  assert.equal(resolved.maxRetries, 2);
  assert.equal(resolved.retryBaseDelayMs, 500);
  assert.equal(resolved.retryMaxDelayMs, 8000);
  assert.deepEqual(resolved.headers, {});
  assert.equal(typeof resolved.fetchImpl, "function");
  assert.equal(typeof resolved.sleepImpl, "function");
  assert.equal(typeof resolved.now, "function");
});

test("config validation rejects missing or invalid fields without leaking the API key", () => {
  const invalidConfigs = [
    { baseUrl: "", apiKey: API_KEY, model: "m" },
    { baseUrl: "not a url", apiKey: API_KEY, model: "m" },
    { baseUrl: "ftp://llm.example.test/v1", apiKey: API_KEY, model: "m" },
    { baseUrl: "https://llm.example.test/v1?x=1", apiKey: API_KEY, model: "m" },
    { baseUrl: "https://llm.example.test/v1", apiKey: "", model: "m" },
    { baseUrl: "https://llm.example.test/v1", apiKey: "   ", model: "m" },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "" },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", timeoutMs: 0 },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", timeoutMs: Number.POSITIVE_INFINITY },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", maxRetries: -1 },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", maxRetries: 1.5 },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", retryBaseDelayMs: -1 },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", retryMaxDelayMs: Number.NaN },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", temperature: Number.POSITIVE_INFINITY },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", maxTokens: 0 },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", maxTokens: 2.5 },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", headers: [] },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", headers: { x: 1 } },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", fetchImpl: "nope" },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", sleepImpl: "nope" },
    { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "m", now: "nope" },
  ];
  for (const config of invalidConfigs) {
    assert.throws(
      () => createOpenAiCompatibleService(config),
      (error) => {
        assert.ok(error instanceof OpenAiCompatibleError);
        assert.equal(error.code, "config");
        assert.equal(error.retryable, false);
        assert.equal(error.message.includes(API_KEY), false);
        return true;
      },
    );
  }
  assert.throws(
    () => createOpenAiCompatibleService({ baseUrl: "https://llm.example.test/v1", model: "m" }),
    /apiKey must be a non-empty string/,
  );
});

test("openAiCompatibleModule provides ai.chat@1 and disposes idempotently", async () => {
  const ctx = createContext();
  const fetchImpl = async () => jsonResponse({ choices: [{ message: { content: "via module" } }] });
  const fiber = ctx.plugin(openAiCompatibleModule, baseConfig({ fetchImpl }));
  assert.equal(fiber.state, "ACTIVE");
  const service = ctx.get("ai.chat@1");
  assert.equal(typeof service.chat, "function");
  assert.equal(typeof service.chatStream, "function");
  const response = await service.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.content, "via module");

  await ctx.dispose();
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.get("ai.chat@1"), undefined);
  await assert.rejects(
    () => service.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.equal(error.code, "aborted");
      assert.match(error.message, /provider disposed/);
      return true;
    },
  );
  service.dispose();
  service.dispose();
  await ctx.dispose();
});

test("openAiCompatibleModule rejects invalid config synchronously", () => {
  const ctx = createContext();
  assert.throws(
    () => ctx.plugin(openAiCompatibleModule, { baseUrl: "https://llm.example.test/v1", apiKey: API_KEY, model: "" }),
    (error) => error.code === "config",
  );
  assert.equal(ctx.has("ai.chat@1"), false);
});

test("dispose aborts in-flight requests", async () => {
  const ctx = createContext();
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  let observedSignal;
  const fetchImpl = async (_url, init) => {
    observedSignal = init.signal;
    started();
    return new Promise(() => {});
  };
  ctx.plugin(openAiCompatibleModule, baseConfig({ fetchImpl, timeoutMs: 5000 }));
  const service = ctx.get("ai.chat@1");
  const pending = service.chat({ messages: [{ role: "user", content: "hi" }] });
  await startedPromise;
  await ctx.dispose();
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "aborted");
    assert.equal(error.retryable, false);
    assert.match(error.message, /provider disposed/);
    return true;
  });
  assert.equal(observedSignal.aborted, true);
});
