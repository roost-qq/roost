// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSandboxAdapter,
  createTestHost,
  makeMessage,
  parseScenarioYaml,
  runScenario,
} from "../src/index.ts";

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

test("sandbox module exposes target qq-official send surface for foreign inbound platform", async () => {
  const adapter = createSandboxAdapter({ appId: "app-x", platform: "other-platform" });
  const host = createTestHost();
  host.load(adapter.module);
  assert.equal(host.ctx.get("adapter.other-platform@1"), adapter.bot);
  assert.equal(host.ctx.get("adapter.qq-official@1"), adapter.bot);
  assert.equal(host.ctx.get("adapter.qq-official.capabilities@1"), adapter.capabilities);
  assert.equal(host.ctx.get("adapter.other-platform.capabilities@1"), adapter.capabilities);

  const message = makeMessage({ platform: "qq-official" });
  assert.deepEqual(await host.ctx.get("adapter.qq-official@1").send(message), { id: "sandbox-1" });
  assert.deepEqual(adapter.sent, [message]);
  assert.deepEqual(host.sent, [message]);

  await host.dispose();
  assert.equal(adapter.bot.closed, true);
  assert.equal(host.ctx.has("adapter.other-platform@1"), false);
  assert.equal(host.ctx.has("adapter.qq-official@1"), false);
  assert.equal(host.ctx.has("adapter.qq-official.capabilities@1"), false);
});

test("direct install keeps foreign adapter isolated unless targetService is requested", () => {
  const adapter = createSandboxAdapter({ appId: "app-x", platform: "other-platform" });
  const host = createTestHost();
  adapter.install(host.ctx);
  assert.equal(host.ctx.get("adapter.other-platform@1"), adapter.bot);
  assert.equal(host.ctx.has("adapter.qq-official@1"), false);
  assert.equal(host.ctx.has("adapter.qq-official.capabilities@1"), false);

  const explicit = createSandboxAdapter({ appId: "app-y", platform: "dsh", targetPlatform: "qq-official" });
  explicit.install(host.ctx, { targetService: true });
  assert.equal(host.ctx.get("adapter.qq-official@1"), explicit.bot);
  assert.equal(host.ctx.get("adapter.dsh@1"), explicit.bot);
});

test("target service registration never overwrites an already provided adapter", async () => {
  const primary = createSandboxAdapter({ appId: "primary", platform: "qq-official" });
  const foreign = createSandboxAdapter({ appId: "foreign", platform: "other-platform" });
  const host = createTestHost();
  host.load(primary.module);
  host.load(foreign.module);
  assert.equal(host.ctx.get("adapter.qq-official@1"), primary.bot);
  assert.equal(host.ctx.get("adapter.other-platform@1"), foreign.bot);
  assert.equal(host.ctx.get("adapter.qq-official.capabilities@1"), primary.capabilities);

  await host.ctx.get("adapter.qq-official@1").send(makeMessage({ id: "m1" }));
  assert.equal(primary.sent.length, 1);
  assert.equal(foreign.sent.length, 0);
  await host.dispose();
  assert.equal(primary.bot.closed, true);
  assert.equal(foreign.bot.closed, true);
});

test("targetPlatform option supports an explicit non-default target platform", async () => {
  const adapter = createSandboxAdapter({ appId: "app-x", platform: "qq-official", targetPlatform: "dsh" });
  const host = createTestHost();
  host.load(adapter.module);
  assert.equal(host.ctx.get("adapter.qq-official@1"), adapter.bot);
  assert.equal(host.ctx.get("adapter.dsh@1"), adapter.bot);
  assert.equal(host.ctx.has("adapter.dsh.capabilities@1"), true);
  await host.ctx.get("adapter.dsh@1").send(makeMessage({ id: "m-dsh" }));
  assert.equal(adapter.sent.length, 1);
  await host.dispose();
  assert.equal(adapter.bot.closed, true);
});

function acceptsEchoSource(checkSource, message, appId) {
  if (!checkSource) return true;
  if (message.platform !== "qq-official") return false;
  return message.botId === appId;
}

function makeEchoScenarioFactory(checkSource) {
  return ({ appId, now }) => ({
    name: "echo",
    apply(ctx) {
      ctx.on("message.received", (message) => {
        if (!acceptsEchoSource(checkSource, message, appId)) return;
        const bot = ctx.get("adapter.qq-official@1");
        if (!bot) return;
        void Promise.resolve(bot.send({
          id: "reply-1",
          platform: "qq-official",
          botId: appId,
          channel: { ...message.channel },
          sender: { id: "bot", role: "owner" },
          segments: message.segments,
          timestamp: now(),
        }));
      });
    },
  });
}

test("SC-ADAPTER-QQ-008 fails when echo source check is removed and passes when kept", async () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "../../../scenarios/adapter-qq-official/echo-negative-foreign-platform.scenario.yaml");
  const scenario = parseScenarioYaml(readFileSync(file, "utf8"), "echo-negative-foreign-platform.scenario.yaml");
  assert.equal(scenario.id, "SC-ADAPTER-QQ-008");

  const honest = await runScenario(scenario, { modules: { echo: makeEchoScenarioFactory(true) } });
  assert.equal(honest.ok, true);
  assert.equal(honest.actual.length, 0);

  const mutated = await runScenario(scenario, { modules: { echo: makeEchoScenarioFactory(false) } });
  assert.equal(mutated.ok, false);
  assert.equal(mutated.actual.length, 1);
  assert.equal(mutated.actual[0].segments[0].text, "foreign");
  assert.equal(mutated.diff[0].path, "replies[0]");
  assert.equal(mutated.diff[0].kind, "extra");
});
