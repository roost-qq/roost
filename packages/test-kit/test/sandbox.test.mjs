// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createSandboxAdapter, createTestHost, makeMessage } from "../dist/index.js";

const runtime = {
  log() {},
  timers: { setTimeout: () => 0, clearTimeout() {} },
  emitMessage() {},
};

test("createSandboxAdapter builds c2c and groupAt messages", () => {
  const adapter = createSandboxAdapter({ appId: "app-x", now: () => 123 });
  const c2c = adapter.inbound.c2c({ id: "m1", content: "hello", sender: "u1", channel: "g1" });
  assert.deepEqual(c2c, {
    id: "m1",
    platform: "qq-official",
    botId: "app-x",
    channel: { id: "g1", type: "private" },
    sender: { id: "u1" },
    segments: [{ type: "text", text: "hello" }],
    timestamp: 123,
  });

  const direct = adapter.inbound.c2c({ id: "m2", content: "hi", sender: "u2" });
  assert.deepEqual(direct.channel, { id: "u2", type: "private" });

  const group = adapter.inbound.groupAt({ id: "m3", content: "at", sender: "u3", groupId: "grp" });
  assert.deepEqual(group.channel, { id: "grp", type: "group" });
  assert.equal(group.sender.id, "u3");
  assert.equal(group.segments[0].text, "at");

  assert.equal(adapter.spec.platform, "qq-official");
  assert.equal(adapter.spec.name, "adapter-sandbox");
  assert.ok(adapter.spec.events.includes("message.received"));
});

test("createSandboxAdapter send records messages, returns sandbox ids and close marks closed", async () => {
  const adapter = createSandboxAdapter({ appId: "app-x" });
  const bot = await adapter.spec.connect({}, runtime);
  const message = makeMessage();
  assert.deepEqual(await bot.send(message), { id: "sandbox-1" });
  assert.deepEqual(await bot.send(makeMessage({ id: "m2" })), { id: "sandbox-2" });
  assert.equal(adapter.sent.length, 2);
  assert.equal(adapter.sent[0], message);
  assert.equal(bot.closed, false);

  await bot.close();
  assert.equal(bot.closed, true);
  await assert.rejects(
    () => bot.send(message),
    (error) => error.code === "ROOST-E-SANDBOX-002",
  );
});

test("createSandboxAdapter sendError supports persistent and one-shot failures", async () => {
  const persistent = createSandboxAdapter({ sendError: new Error("boom") });
  await assert.rejects(
    () => persistent.bot.send(makeMessage()),
    (error) => error.message === "boom" && error.code === "ROOST-E-SANDBOX-001",
  );
  assert.equal(persistent.sent.length, 0);

  let calls = 0;
  const flaky = createSandboxAdapter({
    sendError: () => (calls++ === 0 ? new Error("first") : undefined),
  });
  await assert.rejects(() => flaky.bot.send(makeMessage()), /first/);
  assert.deepEqual(await flaky.bot.send(makeMessage()), { id: "sandbox-1" });
  assert.equal(flaky.sent.length, 1);
});

test("createSandboxAdapter module provides adapter service and capabilities", async () => {
  const adapter = createSandboxAdapter({ appId: "app-x" });
  const host = createTestHost();
  host.load(adapter.module);
  const bot = host.ctx.get("adapter.qq-official@1");
  assert.equal(bot, adapter.bot);
  const capabilities = host.ctx.get("adapter.qq-official.capabilities@1");
  assert.equal(capabilities.maxTextLen, 2000);
  assert.equal(capabilities.rateLimit, 5);
  assert.equal(capabilities.markdown, false);
  assert.equal(typeof capabilities.buttons, "boolean");

  assert.deepEqual(await bot.send(makeMessage()), { id: "sandbox-1" });
  assert.equal(host.sent.length, 1);
  assert.equal(adapter.sent.length, 1);

  await host.dispose();
  assert.equal(adapter.bot.closed, true);
});
