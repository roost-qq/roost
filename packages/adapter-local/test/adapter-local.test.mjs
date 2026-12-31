// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createContext } from "@roost/kernel";
import { validateManifest } from "@roost/sdk";
import { agentCommandModule } from "@roost/agent-command";
import {
  CAPABILITIES_SERVICE_NAME,
  LOCAL_CAPABILITIES,
  SERVICE_NAME,
  createLocalAdapter,
  localAdapterModule,
} from "../src/index.ts";

function makeSession() {
  const store = new Map();
  return {
    async append(scopeId, input) {
      const items = Array.isArray(input) ? input : [input];
      const list = store.get(scopeId) ?? [];
      const added = items.map((item, index) => ({ id: `s${list.length + index}`, scopeId, seq: list.length + index, at: Date.now(), ...item }));
      store.set(scopeId, [...list, ...added]);
      return added;
    },
    async history(scopeId) {
      return [...(store.get(scopeId) ?? [])];
    },
    async reset(scopeId) {
      store.set(scopeId, []);
    },
    async scopes() {
      return [...store.keys()];
    },
    async stats(scopeId) {
      const list = store.get(scopeId) ?? [];
      return { scopeId, count: list.length, firstAt: null, lastAt: null, resetCount: 0 };
    },
    async close() {},
  };
}

test("adapter-local manifest and package metadata match module conventions", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const result = validateManifest(manifest);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(manifest.name, "adapter-local");
  assert.equal(manifest.kind, "adapter");
  assert.equal(manifest.license, "MPL-2.0");
  assert.equal(manifest.api, 1);
  assert.deepEqual(manifest.platforms, ["node", "dsh", "android"]);
  assert.deepEqual(manifest.permissions, []);
  assert.deepEqual(manifest.provides, ["adapter@1", "platform:local"]);
  assert.ok(manifest.budget.maxSrcLines <= 2000);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, "@roost/adapter-local");
  assert.equal(pkg.license, "MPL-2.0");
  for (const version of Object.values(pkg.dependencies)) assert.equal(version, "workspace:*");
  assert.equal(existsSync(new URL("../README.md", import.meta.url)), true);
  assert.equal(existsSync(new URL("../README.en.md", import.meta.url)), true);
});

test("localAdapterModule provides adapter and capabilities services and closes on dispose", async () => {
  const ctx = createContext();
  const fiber = ctx.plugin(localAdapterModule, { botId: "bot-1" });
  await fiber.ready;
  const adapter = ctx.get(SERVICE_NAME);
  const capabilities = ctx.get(CAPABILITIES_SERVICE_NAME);
  assert.equal(adapter.id, "bot-1");
  assert.equal(adapter.platform, "local");
  assert.deepEqual(capabilities, LOCAL_CAPABILITIES);
  assert.equal(adapter.ready, capabilities.ready ?? adapter.ready);
  await adapter.ready;
  const seen = [];
  const off = adapter.onSend((message) => seen.push(message));
  const outbound = { id: "o1", platform: "local", botId: "bot-1", channel: { id: "local", type: "private" }, sender: { id: "bot-1" }, segments: [{ type: "text", text: "hi" }], timestamp: 1 };
  assert.deepEqual(await adapter.send(outbound), { id: "o1" });
  assert.equal(seen.length, 1);
  off();
  await ctx.dispose();
  await assert.rejects(() => adapter.send(outbound), /adapter is closed/);
});

test("emitInbound builds unified private messages with defaults and emits message.received", () => {
  const ctx = createContext();
  const fiber = ctx.plugin(localAdapterModule, { botId: "local-bot-x", now: () => 4321, uuid: () => "uuid-1" });
  void fiber;
  const events = [];
  ctx.on("message.received", (message) => events.push(message));
  const adapter = ctx.get(SERVICE_NAME);
  const message = adapter.emitInbound({ text: "hello local" });
  assert.equal(message.platform, "local");
  assert.equal(message.botId, "local-bot-x");
  assert.equal(message.id, "uuid-1");
  assert.equal(message.timestamp, 4321);
  assert.deepEqual(message.channel, { id: "local", type: "private" });
  assert.deepEqual(message.sender, { id: "local-user" });
  assert.deepEqual(message.segments, [{ type: "text", text: "hello local" }]);
  assert.equal(events.length, 1);
  assert.equal(events[0], message);
  void ctx.dispose();
});

test("emitInbound supports explicit segments, group channel, sender role and overrides without mutating input", () => {
  const adapter = createLocalAdapter({ botId: "b" });
  const segments = [{ type: "text", text: "part" }, { type: "mention", userId: "u" }];
  const message = adapter.emitInbound({
    id: "m9",
    segments,
    channel: { id: "g-9", type: "group" },
    sender: { id: "user-9", role: "admin" },
    botId: "other-bot",
  });
  assert.equal(message.id, "m9");
  assert.equal(message.botId, "other-bot");
  assert.deepEqual(message.channel, { id: "g-9", type: "group" });
  assert.deepEqual(message.sender, { id: "user-9", role: "admin" });
  assert.notEqual(message.segments, segments);
  assert.deepEqual(message.segments, segments);
  segments[0].text = "changed";
  assert.equal(message.segments[0].text, "part");
});

test("emitInbound explicitly rejects malformed or ambiguous input without emitting", () => {
  const emitted = [];
  const adapter = createLocalAdapter({ emit: (m) => emitted.push(m) });
  const bad = [
    undefined,
    {},
    { text: "" },
    { text: "   " },
    { text: "a", segments: [{ type: "text", text: "b" }] },
    { segments: [] },
    { segments: "bad" },
    { segments: [{}] },
    { segments: ["x"] },
    { text: "ok", channel: { id: "", type: "private" } },
    { text: "ok", channel: { type: "channel" } },
    { text: "ok", channel: "private" },
    { text: "ok", sender: {} },
    { text: "ok", sender: { id: "u", role: "superuser" } },
    { text: "ok", sender: null },
    { text: "ok", id: " " },
    { text: "ok", botId: "" },
    "hello",
  ];
  for (const item of bad) assert.throws(() => adapter.emitInbound(item), /adapter-local:/, JSON.stringify(item));
  assert.equal(emitted.length, 0);
});

test("createLocalAdapter validates configuration fields", () => {
  assert.throws(() => createLocalAdapter({ botId: " " }), /botId/);
  assert.throws(() => createLocalAdapter({ capabilities: { maxTextLen: 0 } }), /maxTextLen/);
  assert.throws(() => createLocalAdapter({ capabilities: { maxTextLen: 1.5 } }), /maxTextLen/);
  assert.throws(() => createLocalAdapter({ capabilities: [] }), /capabilities/);
  assert.throws(() => createLocalAdapter({ logger: "nope" }), /logger/);
  const custom = createLocalAdapter({ capabilities: { markdown: true, maxTextLen: 100 } });
  assert.equal(custom.capabilities.markdown, true);
  assert.equal(custom.capabilities.maxTextLen, 100);
  assert.equal(custom.capabilities.buttons, false);
});

test("onSend subscription, unsubscribe and send delivery semantics", async () => {
  const logs = [];
  const adapter = createLocalAdapter({ logger: (line) => logs.push(line) });
  const a = [];
  const b = [];
  const offA = adapter.onSend((m) => a.push(m));
  adapter.onSend((m) => b.push(m));
  adapter.onSend(() => { throw new Error("subscriber boom with secret-like text"); });
  const msg = (id) => ({ id, platform: "local", botId: "local-bot", channel: { id: "local", type: "private" }, sender: { id: "bot" }, segments: [{ type: "text", text: "body-secret" }], timestamp: 1 });
  assert.deepEqual(await adapter.send(msg("r1")), { id: "r1" });
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.ok(logs.some((line) => line.includes("listener failed")));
  assert.ok(!logs.some((line) => line.includes("body-secret")));

  offA();
  offA();
  await adapter.send(msg("r2"));
  assert.equal(a.length, 1);
  assert.equal(b.length, 2);
  assert.throws(() => adapter.onSend("nope"), /listener must be a function/);

  const lonelyLogs = [];
  const lonely = createLocalAdapter({ logger: (line) => lonelyLogs.push(line) });
  await lonely.send(msg("solo"));
  assert.equal(lonelyLogs.length, 1);
  assert.match(lonelyLogs[0], /no subscribers/);
});

test("close is idempotent and stops all further inbound/outbound delivery", async () => {
  const logs = [];
  const adapter = createLocalAdapter({ logger: (line) => logs.push(line) });
  const seen = [];
  adapter.onSend((m) => seen.push(m));
  await adapter.close();
  await adapter.close();
  const late = adapter.onSend((m) => seen.push(m));
  late();
  assert.throws(() => adapter.emitInbound({ text: "late" }), /adapter is closed/);
  await assert.rejects(() => adapter.send({ id: "x" }), /adapter is closed/);
  assert.equal(seen.length, 0);
  assert.equal(logs.length, 0);
});

test("end-to-end local inbound reaches agent-command and replies through adapter.local@1 with account check", async () => {
  const ctx = createContext();
  ctx.plugin(localAdapterModule, { botId: "local-bot" });
  ctx.provide("session@1", makeSession());
  ctx.provide("ai.chat@1", { async chat() { return { content: "pong", model: "fake" }; }, async chatStream() { return { content: "pong" }; } });
  ctx.plugin(agentCommandModule, { logger: () => {} });
  await Promise.all(ctx.fibers.map((fiber) => fiber.ready));
  const adapter = ctx.get(SERVICE_NAME);
  const replies = [];
  adapter.onSend((m) => replies.push(m));
  adapter.emitInbound({ text: "ping" });
  const agent = ctx.get("agent@1");
  await agent.whenIdle();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].botId, "local-bot");
  assert.equal(replies[0].platform, "local");
  assert.deepEqual(replies[0].segments, [{ type: "text", text: "pong" }]);

  adapter.emitInbound({ text: "wrong account", botId: "other-bot" });
  await agent.whenIdle();
  assert.equal(replies.length, 1, "mismatched botId must not receive a reply");
  await ctx.dispose();
});
