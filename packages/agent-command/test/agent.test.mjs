// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { AGENT_SERVICE, METRICS_SERVICE, agentCommandModule } from "../src/index.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../src/config.ts";
import {
  createAgentEnv,
  createFakeAdapter,
  createFakeAi,
  createMemorySession,
  textMessage,
  waitUntil,
} from "./helpers.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("basic private flow assembles system+user, stores assistant and replies", async () => {
  const ai = createFakeAi(() => "你好！");
  const env = createAgentEnv({ ai, config: { systemPrompt: "你是测试助手。" } });
  try {
    env.emit(textMessage("hello", { id: "m1" }));
    await env.settle();
    assert.equal(ai.calls.length, 1);
    assert.deepEqual(ai.calls[0].request.messages, [
      { role: "system", content: "你是测试助手。" },
      { role: "system", content: "[context] platform=qq-official session=private:c1 sender=u1 bot=app1 modality=text" },
      { role: "user", content: "hello" },
    ]);
    assert.equal(env.adapter.sent.length, 1);
    const sent = env.adapter.sent[0];
    assert.equal(sent.platform, "qq-official");
    assert.equal(sent.botId, "app1");
    assert.deepEqual(sent.channel, { id: "c1", type: "private" });
    assert.equal(sent.sender.id, "app1");
    assert.deepEqual(sent.segments, [{ type: "text", text: "你好！" }]);
    const history = await env.session.service.history(env.agent.resolveScope(textMessage("hello")));
    assert.deepEqual(history.map((entry) => [entry.role, entry.content]), [
      ["user", "hello"],
      ["assistant", "你好！"],
    ]);
    assert.deepEqual(history[0].origin, {
      platform: "qq-official",
      botAccount: "app1",
      channelId: "c1",
      senderId: "u1",
    });
    assert.equal(env.metrics.snapshot().received, 1);
    assert.equal(env.metrics.snapshot().triggered, 1);
    assert.equal(env.metrics.snapshot().modelCalls, 1);
    assert.equal(env.metrics.snapshot().replies, 1);
    assert.equal(env.metrics.snapshot().chunks, 1);
    assert.equal(env.metrics.snapshot().sent, 1);
    assert.equal(env.logs.join("\n").includes("hello"), false);
    assert.ok(env.logs.some((line) => line.includes("event=\"reply-sent\"")));
  } finally {
    await env.ctx.dispose();
  }
});

test("multi-turn history accumulates with window trimming and current input once", async () => {
  const ai = createFakeAi((request) => `answer:${request.messages.at(-1).content}`);
  const env = createAgentEnv({ ai, config: { maxMessages: 2, maxChars: 8000 } });
  try {
    env.emit(textMessage("u1", { id: "m1" }));
    await env.settle();
    env.emit(textMessage("u2", { id: "m2" }));
    await env.settle();
    assert.deepEqual(ai.calls[1].request.messages, [
      { role: "system", content: DEFAULT_SYSTEM_PROMPT },
      { role: "user", content: "u1" },
      { role: "assistant", content: "answer:u1" },
      { role: "system", content: "[context] platform=qq-official session=private:c1 sender=u1 bot=app1 modality=text" },
      { role: "user", content: "u2" },
    ]);
    env.emit(textMessage("u3", { id: "m3" }));
    await env.settle();
    assert.deepEqual(ai.calls[2].request.messages.map((m) => `${m.role}:${m.content}`), [
      `system:${DEFAULT_SYSTEM_PROMPT}`,
      "user:u2",
      "assistant:answer:u2",
      "system:[context] platform=qq-official session=private:c1 sender=u1 bot=app1 modality=text",
      "user:u3",
    ]);
    const history = await env.session.service.history(env.agent.resolveScope(textMessage("u1")));
    assert.equal(history.length, 6);
  } finally {
    await env.ctx.dispose();
  }
});

test("model error keeps history clean, redacts logs and sends readable error reply", async () => {
  const ai = createFakeAi(() => new Error("upstream failed api_key=sk-secret1234567890 Bearer tok-abc"));
  const env = createAgentEnv({ ai, config: { secrets: ["custom-secret"], errorReply: "模型开小差了" } });
  try {
    env.emit(textMessage("very-private-content", { id: "m1" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 1);
    assert.deepEqual(env.adapter.sent[0].segments, [{ type: "text", text: "模型开小差了" }]);
    const history = await env.session.service.history(env.agent.resolveScope(textMessage("x")));
    assert.deepEqual(history, []);
    const snapshot = env.metrics.snapshot();
    assert.equal(snapshot.modelCalls, 1);
    assert.equal(snapshot.modelErrors, 1);
    assert.equal(snapshot.replies, 1);
    const joined = env.logs.join("\n");
    assert.equal(joined.includes("sk-secret1234567890"), false);
    assert.equal(joined.includes("tok-abc"), false);
    assert.equal(joined.includes("very-private-content"), false);
    assert.ok(joined.includes("model-error"));
  } finally {
    await env.ctx.dispose();
  }
});

test("split replies are sent in order; mid-send failure stops remaining chunks and queue recovers", async () => {
  const adapter = createFakeAdapter();
  let sendCalls = 0;
  adapter.setError(() => {
    sendCalls += 1;
    return sendCalls === 2 ? new Error("send failed") : undefined;
  });
  const env = createAgentEnv({
    adapter,
    capabilities: { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 },
    aiHandler: () => "1234567890",
  });
  try {
    env.emit(textMessage("go", { id: "m1" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 1);
    assert.equal(env.adapter.sent[0].segments[0].text, "12345");
    let snapshot = env.metrics.snapshot();
    assert.equal(snapshot.chunks, 2);
    assert.equal(snapshot.sent, 1);
    assert.equal(snapshot.dropped, 1);
    assert.equal(snapshot.sendErrors, 1);
    env.emit(textMessage("again", { id: "m2" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 3);
    snapshot = env.metrics.snapshot();
    assert.equal(snapshot.chunks, 4);
    assert.equal(snapshot.sent, 3);
  } finally {
    await env.ctx.dispose();
  }
});

test("quote adds reply segment only to first chunk and markdown downgrade follows capabilities", async () => {
  const adapter = createFakeAdapter();
  const caps = { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 };
  const env = createAgentEnv({
    adapter,
    capabilities: caps,
    aiHandler: () => "abcdefghij",
    config: { output: { quote: true } },
  });
  try {
    env.emit(textMessage("hi", { id: "m1" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 2);
    assert.deepEqual(env.adapter.sent[0].segments, [
      { type: "reply", messageId: "m1" },
      { type: "text", text: "abcde" },
    ]);
    assert.deepEqual(env.adapter.sent[1].segments, [{ type: "text", text: "fghij" }]);
  } finally {
    await env.ctx.dispose();
  }

  const plainEnv = createAgentEnv({ aiHandler: () => "**bold** `code`" });
  try {
    plainEnv.emit(textMessage("md"));
    await plainEnv.settle();
    assert.deepEqual(plainEnv.adapter.sent[0].segments, [{ type: "text", text: "bold code" }]);
  } finally {
    await plainEnv.ctx.dispose();
  }

  const markdownCaps = { markdown: true, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 2000, rateLimit: 5 };
  const mdEnv = createAgentEnv({
    capabilities: markdownCaps,
    aiHandler: () => "**bold** `code`",
    config: { output: { format: "markdown" } },
  });
  try {
    mdEnv.emit(textMessage("md"));
    await mdEnv.settle();
    assert.deepEqual(mdEnv.adapter.sent[0].segments, [{ type: "text", text: "**bold** `code`" }]);
  } finally {
    await mdEnv.ctx.dispose();
  }

  const downgradeEnv = createAgentEnv({
    capabilities: caps,
    aiHandler: () => "**bold**",
    config: { output: { format: "markdown", maxTextLen: 50 } },
  });
  try {
    downgradeEnv.emit(textMessage("md"));
    await downgradeEnv.settle();
    assert.equal(downgradeEnv.adapter.sent[0].segments[0].text, "bold");
  } finally {
    await downgradeEnv.ctx.dispose();
  }
});

test("stream mode collects deltas and requests streaming", async () => {
  const calls = [];
  const ai = {
    async chat() {
      throw new Error("chat should not be called in stream mode");
    },
    async chatStream(request, onDelta) {
      calls.push({ request, deltas: [] });
      onDelta("hel");
      calls[0].deltas.push("hel");
      onDelta("lo");
      calls[0].deltas.push("lo");
      return { content: "", finishReason: "stop", model: "stream-model" };
    },
  };
  const env = createAgentEnv({ ai, config: { stream: true, model: "m-1" } });
  try {
    env.emit(textMessage("hi"));
    await env.settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.stream, true);
    assert.equal(calls[0].request.model, "m-1");
    assert.deepEqual(env.adapter.sent[0].segments, [{ type: "text", text: "hello" }]);
    const history = await env.session.service.history(env.agent.resolveScope(textMessage("x")));
    assert.equal(history[1].content, "hello");
    assert.equal(history[1].meta.model, "stream-model");
  } finally {
    await env.ctx.dispose();
  }
});

test("missing adapter, missing capabilities and empty content degrade without crashing", async () => {
  const session = createMemorySession();
  const ai = createFakeAi(() => "should not run");
  const env = createAgentEnv({ installAdapter: false, session, ai });
  try {
    env.emit(textMessage("hello"));
    await env.settle();
    assert.equal(ai.calls.length, 0);
    assert.equal(env.metrics.snapshot().ignoredByReason["no-adapter"], 1);
    assert.equal(env.metrics.snapshot().triggered, 1);
    assert.equal((await session.service.history(env.agent.resolveScope(textMessage("x")))).length, 0);
  } finally {
    await env.ctx.dispose();
  }

  const noCaps = createAgentEnv({ capabilities: false, aiHandler: () => "ok" });
  try {
    noCaps.emit(textMessage("hello"));
    await noCaps.settle();
    assert.deepEqual(noCaps.adapter.sent[0].segments, [{ type: "text", text: "ok" }]);
  } finally {
    await noCaps.ctx.dispose();
  }

  const emptyAi = createFakeAi(() => "ignored");
  const emptyEnv = createAgentEnv({ ai: emptyAi, config: { emptyReply: "" } });
  try {
    emptyEnv.emit(textMessage("!", { segments: [{ type: "text", text: "!" }] }));
    await emptyEnv.settle();
    assert.equal(emptyAi.calls.length, 0);
    assert.equal(emptyEnv.metrics.snapshot().ignoredByReason.empty, 1);
  } finally {
    await emptyEnv.ctx.dispose();
  }

  const fallbackAi = createFakeAi(() => "ignored");
  const fallbackEnv = createAgentEnv({ ai: fallbackAi, config: { emptyReply: "请说点什么" } });
  try {
    fallbackEnv.emit(textMessage("!", { segments: [{ type: "text", text: "!" }] }));
    await fallbackEnv.settle();
    assert.equal(fallbackAi.calls.length, 0);
    assert.deepEqual(fallbackEnv.adapter.sent[0].segments, [{ type: "text", text: "请说点什么" }]);
  } finally {
    await fallbackEnv.ctx.dispose();
  }
});

test("same-scope messages serialize while different scopes run in parallel", async () => {
  const gates = [deferred(), deferred()];
  let callIndex = 0;
  const ai = createFakeAi(async (request) => {
    const index = callIndex;
    callIndex += 1;
    await gates[index].promise;
    return `ok:${request.messages.at(-1).content}`;
  });
  const env = createAgentEnv({ ai });
  try {
    env.emit(textMessage("first", { id: "m1" }));
    env.emit(textMessage("second", { id: "m2" }));
    await waitUntil(() => ai.calls.length === 1);
    assert.equal(ai.calls.length, 1);
    gates[0].resolve();
    await waitUntil(() => ai.calls.length === 2);
    gates[1].resolve();
    await env.settle();
    assert.equal(env.adapter.sent.length, 2);
    assert.deepEqual(env.adapter.sent.map((m) => m.segments[0].text), ["ok:first", "ok:second"]);
    const history = await env.session.service.history(env.agent.resolveScope(textMessage("x")));
    assert.deepEqual(history.map((entry) => `${entry.role}:${entry.content}`), [
      "user:first",
      "assistant:ok:first",
      "user:second",
      "assistant:ok:second",
    ]);
  } finally {
    await env.ctx.dispose();
  }

  const parallelGates = [deferred(), deferred()];
  let parallelIndex = 0;
  const parallelAi = createFakeAi(async () => {
    const index = parallelIndex;
    parallelIndex += 1;
    await parallelGates[index].promise;
    return `p${index}`;
  });
  const parallelEnv = createAgentEnv({ ai: parallelAi });
  try {
    parallelEnv.emit(textMessage("a", { id: "m1", sender: { id: "u1" }, channel: { id: "u1", type: "private" } }));
    parallelEnv.emit(textMessage("b", { id: "m2", sender: { id: "u2" }, channel: { id: "u2", type: "private" } }));
    await waitUntil(() => parallelAi.calls.length === 2);
    assert.equal(parallelAi.calls.length, 2);
    parallelGates.forEach((gate) => gate.resolve());
    await parallelEnv.settle();
    assert.equal(parallelEnv.adapter.sent.length, 2);
  } finally {
    await parallelEnv.ctx.dispose();
  }
});

test("minIntervalMs paces chunks using injected clock and sleep", async () => {
  let clock = 1000;
  const waits = [];
  const caps = { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 2, rateLimit: 5 };
  const env = createAgentEnv({
    capabilities: caps,
    aiHandler: () => "abcdef",
    config: {
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      output: { minIntervalMs: 300 },
    },
  });
  try {
    env.emit(textMessage("hi"));
    await env.settle();
    assert.equal(env.adapter.sent.length, 3);
    assert.deepEqual(waits, [300, 300]);
    assert.deepEqual(env.adapter.sent.map((m) => m.timestamp), [1000, 1300, 1600]);
    assert.equal(env.metrics.snapshot().rateLimited, 2);
  } finally {
    await env.ctx.dispose();
  }
});

test("maxReplyChars truncates with marker and empty model output is ignored", async () => {
  const env = createAgentEnv({
    aiHandler: () => "x".repeat(100),
    config: { output: { maxReplyChars: 20 } },
  });
  try {
    env.emit(textMessage("long"));
    await env.settle();
    assert.equal(env.adapter.sent.length, 1);
    const text = env.adapter.sent[0].segments[0].text;
    assert.ok(text.length <= 20);
    assert.ok(text.endsWith("…（内容过长，已截断）"));
  } finally {
    await env.ctx.dispose();
  }

  const emptyEnv = createAgentEnv({ aiHandler: () => "" });
  try {
    emptyEnv.emit(textMessage("hi"));
    await emptyEnv.settle();
    assert.equal(emptyEnv.adapter.sent.length, 0);
    assert.equal(emptyEnv.metrics.snapshot().ignoredByReason["empty-model"], 1);
    const history = await emptyEnv.session.service.history(emptyEnv.agent.resolveScope(textMessage("x")));
    assert.deepEqual(history, []);
  } finally {
    await emptyEnv.ctx.dispose();
  }
});

test("session failures send error reply on history error and append failures keep delivered replies", async () => {
  const session = createMemorySession();
  const env = createAgentEnv({ session, aiHandler: () => "ok" });
  try {
    session.service.failures.append = 1;
    env.emit(textMessage("one", { id: "m1" }));
    await env.settle();
    assert.equal(env.metrics.snapshot().sessionErrors, 1);
    assert.equal(env.metrics.snapshot().modelCalls, 1);
    assert.deepEqual(env.adapter.sent[0].segments, [{ type: "text", text: "ok" }]);
    assert.deepEqual(await session.service.history(env.agent.resolveScope(textMessage("x"))), []);
    assert.ok(env.logs.some((line) => line.includes("session-append-turn")));

    session.service.failures.history = 1;
    env.emit(textMessage("two", { id: "m2" }));
    await env.settle();
    assert.equal(env.metrics.snapshot().sessionErrors, 2);
    assert.equal(env.metrics.snapshot().modelCalls, 1);
    assert.deepEqual(env.adapter.sent[1].segments, [{ type: "text", text: "抱歉，模型调用失败，请稍后再试。" }]);
  } finally {
    await env.ctx.dispose();
  }
});

test("dispose removes listeners and services idempotently; re-apply does not duplicate handlers", async () => {
  const ctx = createContext();
  const adapter = createFakeAdapter();
  const ai = createFakeAi(() => "ok");
  const session = createMemorySession();
  ctx.provide("adapter.qq-official@1", adapter.bot);
  ctx.provide("adapter.qq-official.capabilities@1", adapter.capabilities);
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  const fiber = ctx.plugin(agentCommandModule, {});
  try {
    ctx.emit("message.received", textMessage("one"));
    await waitUntil(() => adapter.sent.length === 1);
    await fiber.dispose();
    assert.equal(ctx.get(METRICS_SERVICE), undefined);
    assert.equal(ctx.get(AGENT_SERVICE), undefined);
    ctx.emit("message.received", textMessage("two"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(adapter.sent.length, 1);
    const second = ctx.plugin(agentCommandModule, {});
    ctx.emit("message.received", textMessage("three"));
    await waitUntil(() => adapter.sent.length === 2);
    assert.equal(adapter.sent.length, 2);
    await second.dispose();
    ctx.emit("message.received", textMessage("four"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(adapter.sent.length, 2);
  } finally {
    await ctx.dispose();
  }
});

test("self messages, ignored group chatter and invalid events are counted without side effects", async () => {
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({ ai });
  try {
    env.emit(textMessage("self", { sender: { id: "app1" } }));
    env.emit(textMessage("chatter", { platform: "telegram", channel: { id: "g1", type: "group" } }));
    env.ctx.emit("message.received", null);
    await env.settle();
    assert.equal(ai.calls.length, 0);
    const snapshot = env.metrics.snapshot();
    assert.equal(snapshot.received, 3);
    assert.equal(snapshot.ignoredByReason.self, 1);
    assert.equal(snapshot.ignoredByReason["not-triggered"], 1);
    assert.equal(snapshot.ignoredByReason.invalid, 1);
    assert.equal(env.adapter.sent.length, 0);
  } finally {
    await env.ctx.dispose();
  }
});
