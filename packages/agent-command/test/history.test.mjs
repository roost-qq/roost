// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SYSTEM_PROMPT } from "../src/config.ts";
import {
  createAgentEnv,
  createFakeAdapter,
  createFakeAi,
  createMemorySession,
  textMessage,
  waitUntil,
} from "./helpers.mjs";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("model failure leaves history empty and next prompt omits the failed user message", async () => {
  let call = 0;
  const ai = createFakeAi(() => {
    call += 1;
    if (call === 1) throw new Error("upstream 400");
    return "second-ok";
  });
  const env = createAgentEnv({ ai });
  try {
    env.emit(textMessage("failed-user-body", { id: "m1" }));
    await env.settle();
    assert.deepEqual(env.adapter.sent[0].segments, [{ type: "text", text: "抱歉，模型调用失败，请稍后再试。" }]);
    assert.deepEqual(await env.session.service.history(env.agent.resolveScope(textMessage("x"))), []);
    env.emit(textMessage("next", { id: "m2" }));
    await env.settle();
    assert.deepEqual(ai.calls[1].request.messages, [
      { role: "system", content: DEFAULT_SYSTEM_PROMPT },
{ role: "system", content: "[context] platform=qq-official session=private:c1 sender=u1 bot=app1 modality=text" },
      { role: "user", content: "next" },
    ]);
  } finally {
    await env.ctx.dispose();
  }
});

test("first-chunk send failure leaves history empty and records reply-failed status", async () => {
  const adapter = createFakeAdapter();
  adapter.setError(new Error("send failed"));
  const env = createAgentEnv({ adapter, aiHandler: () => "model-reply" });
  try {
    env.emit(textMessage("failed-send", { id: "m1" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 0);
    assert.deepEqual(await env.session.service.history(env.agent.resolveScope(textMessage("x"))), []);
    assert.equal(env.metrics.snapshot().replyFailed, 1);
    const failed = env.logs.find((line) => line.includes("reply-failed"));
    assert.ok(failed);
    assert.ok(failed.includes("deliveredChunks=0"));
    assert.ok(failed.includes("totalChunks=1"));
    assert.ok(failed.includes('status="failed"'));
    assert.equal(env.logs.join("\n").includes("model-reply"), false);

    adapter.setError(undefined);
    env.emit(textMessage("retry", { id: "m2" }));
    await env.settle();
    assert.deepEqual(env.adapter.sent[0].segments, [{ type: "text", text: "model-reply" }]);
    const history = await env.session.service.history(env.agent.resolveScope(textMessage("x")));
    assert.deepEqual(history.map((entry) => [entry.role, entry.content]), [
      ["user", "retry"],
      ["assistant", "model-reply"],
    ]);
  } finally {
    await env.ctx.dispose();
  }
});

test("partial multi-chunk delivery failure leaves history empty and logs delivered counts", async () => {
  const adapter = createFakeAdapter();
  let sends = 0;
  adapter.setError(() => {
    sends += 1;
    return sends === 2 ? new Error("second chunk failed") : undefined;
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
    assert.deepEqual(await env.session.service.history(env.agent.resolveScope(textMessage("x"))), []);
    const snapshot = env.metrics.snapshot();
    assert.equal(snapshot.chunks, 2);
    assert.equal(snapshot.sent, 1);
    assert.equal(snapshot.dropped, 1);
    assert.equal(snapshot.sendErrors, 1);
    assert.equal(snapshot.replyFailed, 1);
    const failed = env.logs.find((line) => line.includes("reply-failed"));
    assert.ok(failed);
    assert.ok(failed.includes("deliveredChunks=1"));
    assert.ok(failed.includes("totalChunks=2"));
    assert.ok(failed.includes('status="failed"'));
    assert.equal(env.logs.join("\n").includes("1234567890"), false);
  } finally {
    await env.ctx.dispose();
  }
});

test("dispose during multi-chunk send drops remaining chunks without writing history", async () => {
  const adapter = createFakeAdapter();
  const originalSend = adapter.bot.send.bind(adapter.bot);
  let sends = 0;
  let env;
  adapter.bot.send = async (message) => {
    sends += 1;
    const result = await originalSend(message);
    if (sends === 1) await env.fiber.dispose();
    return result;
  };
  env = createAgentEnv({
    adapter,
    capabilities: { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 },
    aiHandler: () => "abcdefghij",
  });
  try {
    env.emit(textMessage("go", { id: "m1" }));
    await waitUntil(() => env.logs.some((line) => line.includes("reply-failed")));
    assert.equal(env.adapter.sent.length, 1);
    assert.deepEqual(await env.session.service.history(env.agent.resolveScope(textMessage("x"))), []);
    const failed = env.logs.find((line) => line.includes("reply-failed"));
    assert.ok(failed.includes("deliveredChunks=1"));
    assert.ok(failed.includes("totalChunks=2"));
    assert.ok(failed.includes('status="dropped"'));
    assert.equal(env.metrics.snapshot().replyFailed, 1);
  } finally {
    await env.ctx.dispose();
  }
});

test("successful turn appends user and assistant once with origin, segments and meta", async () => {
  const session = createMemorySession();
  const calls = [];
  const originalAppend = session.service.append.bind(session.service);
  session.service.append = async (scopeId, input) => {
    calls.push({ scopeId, input });
    return originalAppend(scopeId, input);
  };
  const env = createAgentEnv({
    session,
    aiHandler: () => ({ content: "answer", finishReason: "stop", model: "fake-model" }),
    config: { model: "configured-model" },
  });
  try {
    const message = textMessage("hello", { id: "m1" });
    env.emit(message);
    await env.settle();
    assert.equal(calls.length, 1);
    const input = calls[0].input;
    assert.equal(Array.isArray(input), true);
    assert.equal(input.length, 2);
    assert.deepEqual(input.map((entry) => entry.role), ["user", "assistant"]);
    assert.deepEqual(input[0], {
      role: "user",
      content: "hello",
      segments: message.segments,
      origin: { platform: "qq-official", botAccount: "app1", channelId: "c1", senderId: "u1" },
      meta: { messageId: "m1", trigger: "private" },
    });
    assert.deepEqual(input[1], {
      role: "assistant",
      content: "answer",
      origin: { platform: "qq-official", botAccount: "app1", channelId: "c1", senderId: "u1" },
      meta: { model: "fake-model", finishReason: "stop", trigger: "private" },
    });
    const history = await session.service.history(env.agent.resolveScope(message));
    assert.equal(history.length, 2);
    assert.deepEqual(history[0].segments, message.segments);
    assert.equal(history[1].meta.model, "fake-model");
  } finally {
    await env.ctx.dispose();
  }
});

test("short user content echoed by an upstream error is redacted from logs", async () => {
  const ai = createFakeAi(() => new Error("bad request body: very-private-body"));
  const env = createAgentEnv({ ai });
  try {
    env.emit(textMessage("very-private-body", { id: "m1" }));
    await env.settle();
    const joined = env.logs.join("\n");
    assert.equal(joined.includes("very-private-body"), false);
    assert.ok(joined.includes("model-error"));
  } finally {
    await env.ctx.dispose();
  }
});

test("error logs bound echoes, redact secrets and are well-formed in stream and non-stream modes", async () => {
  const echo = "Z".repeat(1000);
  for (const stream of [false, true]) {
    const ai = createFakeAi(
      () => new Error(`api_key=sk-secret1234567890 Bearer tok-xyz custom-secret 400 echo=${echo} \uD800`),
    );
    const env = createAgentEnv({ ai, config: { stream, secrets: ["custom-secret"] } });
    try {
      env.emit(textMessage("very-private-body", { id: "m1" }));
      await env.settle();
      const joined = env.logs.join("\n");
      assert.equal(joined.includes(echo), false);
      assert.equal(joined.includes("sk-secret1234567890"), false);
      assert.equal(joined.includes("tok-xyz"), false);
      assert.equal(joined.includes("custom-secret"), false);
      assert.equal(joined.includes("very-private-body"), false);
      assert.equal(LONE_SURROGATE.test(joined), false);
      assert.ok(joined.includes("model-error"));
      const line = env.logs.find((entry) => entry.includes("model-error"));
      assert.ok(line.length < 600);
      assert.ok(line.includes("api_key=***"));
    } finally {
      await env.ctx.dispose();
    }
  }
});

test("adapter send errors are summarized with bounded, redacted fields", async () => {
  const echo = "S".repeat(1000);
  const adapter = createFakeAdapter();
  adapter.setError(new Error(`api_key=sk-secret1234567890 echo=${echo} \uD800`));
  const env = createAgentEnv({ adapter, aiHandler: () => "reply" });
  try {
    env.emit(textMessage("hello", { id: "m1" }));
    await env.settle();
    const joined = env.logs.join("\n");
    assert.equal(joined.includes(echo), false);
    assert.equal(joined.includes("sk-secret1234567890"), false);
    assert.equal(LONE_SURROGATE.test(joined), false);
    const line = env.logs.find((entry) => entry.includes("send-error"));
    assert.ok(line);
    assert.ok(line.length < 600);
    assert.ok(line.includes("api_key=***"));
    assert.equal(env.metrics.snapshot().sendErrors, 1);
  } finally {
    await env.ctx.dispose();
  }
});

test("group multi-chunk replies all quote the original inbound message id", async () => {
  const env = createAgentEnv({
    capabilities: { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 },
    aiHandler: () => "abcdefghij",
  });
  try {
    const message = textMessage("go", { id: "in-1", channel: { id: "g1", type: "group" }, sender: { id: "u1" } });
    env.emit(message);
    await env.settle();
    assert.equal(env.adapter.sent.length, 2);
    for (const sent of env.adapter.sent) {
      assert.deepEqual(sent.segments[0], { type: "reply", messageId: "in-1" });
      assert.deepEqual(sent.segments[1].type, "text");
    }
    assert.deepEqual(env.adapter.sent.map((sent) => sent.segments[1].text), ["abcde", "fghij"]);
  } finally {
    await env.ctx.dispose();
  }
});
