// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { MESSAGE_DELIVERED_EVENT } from "../src/index.ts";
import { createAgentEnv, createFakeAdapter, textMessage } from "./helpers.mjs";

function collectSentEvents(env) {
  const events = [];
  env.ctx.on(MESSAGE_DELIVERED_EVENT, (payload) => events.push(payload));
  return events;
}

test("successful reply emits message.delivered with scope, sender and external id", async () => {
  const env = createAgentEnv({ config: { output: { quote: true } } });
  const events = collectSentEvents(env);
  try {
    const message = textMessage("hello", { id: "m1" });
    env.emit(message);
    await env.settle();
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.platform, "qq-official");
    assert.equal(event.botId, "app1");
    assert.equal(event.scopeId, env.agent.resolveScope(message));
    assert.equal(event.channelType, "private");
    assert.equal(event.senderId, "app1");
    assert.equal(event.senderRole, "owner");
    assert.equal(event.externalId, "out-1");
    assert.equal(event.content, "reply");
    assert.equal(typeof event.timestamp, "number");
    assert.equal(JSON.stringify(event).includes("reply"), true);
  } finally {
    await env.ctx.dispose();
  }
});

test("split replies emit one event per sent chunk only after full delivery", async () => {
  const env = createAgentEnv({
    capabilities: { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 },
    aiHandler: () => "1234567890",
    config: { output: { quote: true } },
  });
  const events = collectSentEvents(env);
  try {
    env.emit(textMessage("go", { id: "m1" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 2);
    assert.deepEqual(events.map((event) => event.content), ["12345", "67890"]);
    assert.deepEqual(events.map((event) => event.externalId), ["out-1", "out-2"]);
  } finally {
    await env.ctx.dispose();
  }
});

test("failed delivery emits no message.delivered event, including partial mid-chunk failures", async () => {
  const adapter = createFakeAdapter();
  let calls = 0;
  adapter.setError(() => {
    calls += 1;
    return new Error("send boom");
  });
  const env = createAgentEnv({
    adapter,
    capabilities: { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 },
    aiHandler: () => "1234567890",
  });
  const events = collectSentEvents(env);
  try {
    env.emit(textMessage("go", { id: "m1" }));
    await env.settle();
    assert.equal(calls, 1);
    assert.equal(env.adapter.sent.length, 0);
    assert.equal(events.length, 0);

    const partial = createFakeAdapter();
    let partialCalls = 0;
    partial.setError(() => {
      partialCalls += 1;
      return partialCalls === 2 ? new Error("second chunk failed") : undefined;
    });
    const env2 = createAgentEnv({
      adapter: partial,
      capabilities: { markdown: false, buttons: false, recall: true, edit: false, mediaUpload: false, maxTextLen: 5, rateLimit: 5 },
      aiHandler: () => "1234567890",
    });
    const events2 = collectSentEvents(env2);
    try {
      env2.emit(textMessage("go", { id: "m2" }));
      await env2.settle();
      assert.equal(partial.sent.length, 1);
      assert.equal(events2.length, 0);
    } finally {
      await env2.ctx.dispose();
    }
  } finally {
    await env.ctx.dispose();
  }
});

test("listener exceptions during message.delivered emit do not break reply delivery", async () => {
  const env = createAgentEnv();
  env.ctx.on(MESSAGE_DELIVERED_EVENT, () => {
    throw new Error("listener boom");
  });
  try {
    env.emit(textMessage("hello", { id: "m1" }));
    await env.settle();
    assert.equal(env.adapter.sent.length, 1);
    assert.equal(env.metrics.snapshot().sent, 1);
    assert.equal(env.metrics.snapshot().sendErrors, 0);
  } finally {
    await env.ctx.dispose();
  }
});
