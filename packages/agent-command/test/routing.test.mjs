// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import {
  AGENT_SERVICE,
  METRICS_SERVICE,
  agentCommandModule,
  createGroupSwitchStore,
  groupSwitchKey,
} from "../src/index.ts";
import {
  createFakeAdapter,
  createFakeAi,
  createFakeKv,
  createMemorySession,
  textMessage,
} from "./helpers.mjs";

function installAdapter(ctx, platform, adapter) {
  ctx.provide(`adapter.${platform}@1`, adapter.bot);
  ctx.provide(`adapter.${platform}.capabilities@1`, adapter.capabilities);
}

function installAccountAdapter(ctx, platform, account, adapter) {
  ctx.provide(`adapter.${platform}.${account}@1`, adapter.bot);
  ctx.provide(`adapter.${platform}.${account}.capabilities@1`, adapter.capabilities);
}

function startEnv({ ctx, ai, session, config = {} }) {
  const logs = [];
  const fiber = ctx.plugin(agentCommandModule, { ...config, logger: (line) => logs.push(line) });
  const agent = ctx.get(AGENT_SERVICE);
  return {
    fiber,
    agent,
    metrics: ctx.get(METRICS_SERVICE),
    logs,
    async settle() {
      await agent.whenIdle();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("custom aiService and sessionService names activate immediately and converse", async () => {
  const ctx = createContext();
  const adapter = createFakeAdapter({ platform: "qq-official", id: "app1" });
  installAdapter(ctx, "qq-official", adapter);
  const ai = createFakeAi(() => "custom-ok");
  const session = createMemorySession();
  ctx.provide("custom.ai@1", ai.ai);
  ctx.provide("custom.session@1", session.service);
  const env = startEnv({
    ctx,
    ai,
    session,
    config: { aiService: "custom.ai@1", sessionService: "custom.session@1" },
  });
  try {
    assert.equal(env.fiber.state, "ACTIVE");
    assert.equal(agentCommandModule.inject, undefined);
    ctx.emit("message.received", textMessage("hello"));
    await env.settle();
    assert.equal(ai.calls.length, 1);
    assert.deepEqual(adapter.sent[0].segments, [{ type: "text", text: "custom-ok" }]);
    const history = await session.service.history(env.agent.resolveScope(textMessage("hello")));
    assert.deepEqual(history.map((entry) => [entry.role, entry.content]), [
      ["user", "hello"],
      ["assistant", "custom-ok"],
    ]);
  } finally {
    await ctx.dispose();
  }
});

test("missing configured services send error replies, stay active and still dispose", async () => {
  const ctx = createContext();
  const adapter = createFakeAdapter({ platform: "qq-official", id: "app1" });
  installAdapter(ctx, "qq-official", adapter);
  const session = createMemorySession();
  ctx.provide(CONTRACTS.session, session.service);
  const env = startEnv({
    ctx,
    ai: undefined,
    session,
    config: { aiService: "missing.ai@1", errorReply: "ai unavailable" },
  });
  try {
    assert.equal(env.fiber.state, "ACTIVE");
    ctx.emit("message.received", textMessage("hello", { id: "m1" }));
    await env.settle();
    assert.deepEqual(adapter.sent.at(-1).segments, [{ type: "text", text: "ai unavailable" }]);
    assert.equal(env.metrics.snapshot().modelErrors, 1);
    await env.fiber.dispose();
    assert.equal(env.fiber.state, "DISPOSED");
    assert.equal(ctx.get(AGENT_SERVICE), undefined);
  } finally {
    await ctx.dispose();
  }

  const ctx2 = createContext();
  const adapter2 = createFakeAdapter({ platform: "qq-official", id: "app1" });
  installAdapter(ctx2, "qq-official", adapter2);
  const ai2 = createFakeAi(() => "should not run");
  ctx2.provide(CONTRACTS.aiChat, ai2.ai);
  const env2 = startEnv({
    ctx: ctx2,
    ai: ai2,
    session: undefined,
    config: { sessionService: "missing.session@1", errorReply: "session unavailable" },
  });
  try {
    ctx2.emit("message.received", textMessage("hello", { id: "m2" }));
    await env2.settle();
    assert.deepEqual(adapter2.sent.at(-1).segments, [{ type: "text", text: "session unavailable" }]);
    assert.equal(env2.metrics.snapshot().sessionErrors, 1);
    assert.equal(ai2.calls.length, 0);
    await env2.fiber.dispose();
  } finally {
    await ctx2.dispose();
  }
});

test("same-platform accounts route to account-level adapters without cross-sending", async () => {
  const ctx = createContext();
  const adapterA = createFakeAdapter({ platform: "qq-official", id: "appA" });
  const adapterB = createFakeAdapter({ platform: "qq-official", id: "appB" });
  installAccountAdapter(ctx, "qq-official", "appA", adapterA);
  installAccountAdapter(ctx, "qq-official", "appB", adapterB);
  const ai = createFakeAi((request) => `echo:${request.messages.at(-1).content}`);
  const session = createMemorySession();
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  const env = startEnv({ ctx, ai, session });
  try {
    ctx.emit("message.received", textMessage("from-a", { id: "m1", botId: "appA" }));
    ctx.emit("message.received", textMessage("from-b", { id: "m2", botId: "appB" }));
    await env.settle();
    assert.equal(adapterA.sent.length, 1);
    assert.equal(adapterB.sent.length, 1);
    assert.equal(adapterA.sent[0].botId, "appA");
    assert.equal(adapterA.sent[0].segments.at(-1).text, "echo:from-a");
    assert.equal(adapterB.sent[0].botId, "appB");
    assert.equal(adapterB.sent[0].segments.at(-1).text, "echo:from-b");
  } finally {
    await ctx.dispose();
  }
});

test("adapterService and capabilitiesService templates substitute platform and botId", async () => {
  const ctx = createContext();
  const adapter = createFakeAdapter({ platform: "qq-official", id: "bot-7" });
  installAccountAdapter(ctx, "qq-official", "bot-7", adapter);
  const ai = createFakeAi(() => "abcdef");
  const session = createMemorySession();
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  const env = startEnv({
    ctx,
    ai,
    session,
    config: {
      adapterService: "adapter.{platform}.{botId}@1",
      capabilitiesService: "adapter.{platform}.{botId}.capabilities@1",
      output: { maxTextLen: 3 },
    },
  });
  try {
    ctx.emit("message.received", textMessage("hi", { id: "m1", botId: "bot-7" }));
    await env.settle();
    assert.equal(adapter.sent.length, 2);
    assert.deepEqual(adapter.sent.map((message) => message.segments.at(-1).text), ["abc", "def"]);
  } finally {
    await ctx.dispose();
  }
});

test("generic adapter with a different id is rejected on every reply path", async () => {
  const ctx = createContext();
  const adapter = createFakeAdapter({ platform: "qq-official", id: "app1" });
  installAdapter(ctx, "qq-official", adapter);
  const ai = createFakeAi(() => "should not run");
  const session = createMemorySession();
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  const env = startEnv({ ctx, ai, session, config: { emptyReply: "empty" } });
  try {
    const base = { botId: "app2" };
    ctx.emit("message.received", textMessage("hello", { ...base, id: "m1" }));
    ctx.emit("message.received", textMessage("!", { ...base, id: "m2", segments: [{ type: "text", text: "!" }] }));
    ctx.emit("message.received", textMessage("/help", { ...base, id: "m3" }));
    const errorAi = createFakeAi(() => new Error("boom"));
    const errorCtx = createContext();
    installAdapter(errorCtx, "qq-official", adapter);
    errorCtx.provide(CONTRACTS.aiChat, errorAi.ai);
    errorCtx.provide(CONTRACTS.session, session.service);
    const errorEnv = startEnv({ ctx: errorCtx, ai: errorAi, session, config: { errorReply: "err" } });
    try {
      errorCtx.emit("message.received", textMessage("hello", { ...base, id: "m4" }));
      await errorEnv.settle();
      assert.equal(adapter.sent.length, 0);
      assert.equal(errorEnv.metrics.snapshot().ignoredByReason["adapter-account-mismatch"], 1);
    } finally {
      await errorCtx.dispose();
    }
    await env.settle();
    assert.equal(adapter.sent.length, 0);
    assert.equal(ai.calls.length, 0);
    assert.equal(env.metrics.snapshot().ignoredByReason["adapter-account-mismatch"], 3);
  } finally {
    await ctx.dispose();
  }
});

test("adapter with empty id and cross-platform inbound never send through qq adapter", async () => {
  const ctx = createContext();
  const adapter = createFakeAdapter({ platform: "qq-official", id: "app1" });
  installAdapter(ctx, "qq-official", adapter);
  const ai = createFakeAi(() => "should not run");
  const session = createMemorySession();
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  const env = startEnv({ ctx, ai, session });
  try {
    ctx.emit(
      "message.received",
      textMessage("hello", {
        id: "m1",
        platform: "telegram",
        botId: "app1",
        channel: { id: "g1", type: "group" },
        segments: [{ type: "mention", userId: "app1" }, { type: "text", text: " hello" }],
      }),
    );
    await env.settle();
    assert.equal(adapter.sent.length, 0);
    assert.equal(env.metrics.snapshot().ignoredByReason["no-adapter"], 1);
  } finally {
    await ctx.dispose();
  }

  const ctx2 = createContext();
  const emptyId = createFakeAdapter({ platform: "qq-official", id: "" });
  installAdapter(ctx2, "qq-official", emptyId);
  const session2 = createMemorySession();
  ctx2.provide(CONTRACTS.aiChat, createFakeAi(() => "should not run").ai);
  ctx2.provide(CONTRACTS.session, session2.service);
  const env2 = startEnv({ ctx: ctx2, ai: undefined, session: session2 });
  try {
    ctx2.emit("message.received", textMessage("hello", { id: "m2", botId: "app1" }));
    await env2.settle();
    assert.equal(emptyId.sent.length, 0);
    assert.equal(env2.metrics.snapshot().ignoredByReason["adapter-account-mismatch"], 1);
  } finally {
    await ctx2.dispose();
  }
});

test("group switch key v2 is collision-free for delimiters, control chars and Unicode", () => {
  const cases = [
    { platform: "qq-official", botAccount: "a:b", channelId: "c" },
    { platform: "qq-official", botAccount: "a", channelId: "b:c" },
    { platform: "qq-official", botAccount: "a/b", channelId: "c" },
    { platform: "qq-official", botAccount: "a", channelId: "b/c" },
    { platform: "qq-official", botAccount: "a\u001fb", channelId: "c" },
    { platform: "qq-official", botAccount: "a", channelId: "b\u001fc" },
    { platform: "qq", botAccount: "official:a", channelId: "b" },
    { platform: "qq:official", botAccount: "a", channelId: "b" },
    { platform: "qq-official", botAccount: "账户", channelId: "群:1/2\u001f" },
  ];
  const keys = new Set(cases.map((target) => groupSwitchKey(target)));
  assert.equal(keys.size, cases.length);
  for (const key of keys) assert.ok(key.startsWith("group-switch:v2:"));
  assert.equal(groupSwitchKey(cases[0]), groupSwitchKey({ ...cases[0] }));
  assert.notEqual(groupSwitchKey(cases[0]), groupSwitchKey(cases[1]));
});

test("group switch key rejects empty fields and store fails closed for malformed targets", async () => {
  assert.throws(
    () => groupSwitchKey({ platform: "", botAccount: "a", channelId: "g" }),
    /platform must be a non-empty string/,
  );
  assert.throws(
    () => groupSwitchKey({ platform: "qq-official", botAccount: "", channelId: "g" }),
    /botAccount must be a non-empty string/,
  );
  assert.throws(
    () => groupSwitchKey({ platform: "qq-official", botAccount: "a", channelId: "" }),
    /channelId must be a non-empty string/,
  );
  const warnings = [];
  const kv = createFakeKv();
  const store = createGroupSwitchStore({
    kv: () => kv,
    namespace: "agent-command",
    defaultEnabled: true,
    warn: (event, fields) => warnings.push({ event, fields }),
  });
  const bad = { platform: "qq-official", botAccount: "app1", channelId: "" };
  assert.equal(await store.isEnabled(bad), false);
  await assert.rejects(() => store.setEnabled(bad, true), /group switch persistence failed: group switch key: channelId/);
  assert.equal(warnings.length, 1);
  assert.equal(kv.store.size, 0);
});

test("group switch never reads legacy keys, writes only v2 keys and fails closed on KV read errors", async () => {
  const kv = createFakeKv();
  const legacyKey = "group-switch:qq-official:app1:g1";
  const v2Key = groupSwitchKey({ platform: "qq-official", botAccount: "app1", channelId: "g1" });
  await kv.set("agent-command", legacyKey, "0");
  const store = createGroupSwitchStore({ kv: () => kv, namespace: "agent-command", defaultEnabled: true });
  const target = { platform: "qq-official", botAccount: "app1", channelId: "g1" };
  assert.equal(await store.isEnabled(target), true);
  await store.setEnabled(target, true);
  assert.equal(kv.store.get(`agent-command\u001f${v2Key}`), "1");
  assert.equal(kv.store.get(`agent-command\u001f${legacyKey}`), "0");
  assert.equal(await store.isEnabled(target), true);

  await kv.set("agent-command", legacyKey, "0");
  assert.equal(await store.isEnabled(target), true, "legacy key 0 must not disable v2");
  await kv.set("agent-command", v2Key, "0");
  await kv.set("agent-command", legacyKey, "1");
  assert.equal(await store.isEnabled(target), false, "legacy key 1 must not enable v2");
  await kv.set("agent-command", v2Key, "unexpected");
  assert.equal(await store.isEnabled(target), true, "invalid v2 value uses default without legacy fallback");

  await kv.set("agent-command", v2Key, "1");
  assert.equal(await store.isEnabled(target), true);
  const failClosed = createGroupSwitchStore({ kv: () => kv, namespace: "agent-command", defaultEnabled: true });
  kv.get = async () => {
    throw new Error("read down");
  };
  assert.equal(await failClosed.isEnabled(target), false);
  assert.equal(await store.isEnabled(target), true);
});
