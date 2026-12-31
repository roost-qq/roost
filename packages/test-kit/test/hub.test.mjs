// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createSandboxAdapter, createSandboxHub, createTestHost } from "../src/index.ts";

function makeHub() {
  return createSandboxHub({
    now: () => 42,
    accounts: [
      { platform: "qq-official", botId: "bot-a", capabilities: { markdown: true, maxTextLen: 500 } },
      { platform: "qq-official", botId: "bot-b" },
      { platform: "dsh", botId: "bot-d", sendError: new Error("dsh send boom") },
    ],
  });
}

test("same-platform accounts register distinct scoped services and keep sent records isolated", async () => {
  const hub = makeHub();
  const host = createTestHost();
  host.load(hub.module);

  const adapterA = hub.adapter("qq-official", "bot-a");
  const adapterB = hub.adapter("qq-official", "bot-b");
  const generic = host.ctx.get("adapter.qq-official@1");
  assert.equal(generic, adapterA.bot);
  assert.equal(host.ctx.get("adapter.qq-official.capabilities@1"), adapterA.capabilities);
  assert.equal(adapterA.capabilities.markdown, true);
  assert.equal(adapterA.capabilities.maxTextLen, 500);
  assert.equal(host.ctx.get("adapter.qq-official.bot-a@1"), adapterA.bot);
  assert.equal(host.ctx.get("adapter.qq-official.bot-b@1"), adapterB.bot);
  assert.notEqual(host.ctx.get("adapter.qq-official.bot-a@1"), host.ctx.get("adapter.qq-official.bot-b@1"));
  assert.equal(host.ctx.get("adapter.qq-official.bot-b.capabilities@1").maxTextLen, 2000);
  assert.equal(host.ctx.get("adapter.qq-official.bot-a.capabilities@1").markdown, true);

  const msgA = hub.inbound.c2c({
    platform: "qq-official",
    botId: "bot-a",
    id: "m1",
    content: "hello a",
    sender: "u1",
    channel: "c1",
  });
  const msgB = hub.inbound.c2c({
    platform: "qq-official",
    botId: "bot-b",
    id: "m2",
    content: "hello b",
    sender: "u2",
    channel: "c2",
  });
  assert.deepEqual(msgA, {
    id: "m1",
    platform: "qq-official",
    botId: "bot-a",
    channel: { id: "c1", type: "private" },
    sender: { id: "u1" },
    segments: [{ type: "text", text: "hello a" }],
    timestamp: 42,
  });
  assert.equal(msgB.botId, "bot-b");

  await adapterA.bot.send(msgA);
  await adapterB.bot.send(msgB);
  assert.deepEqual(hub.sent("qq-official", "bot-a"), [msgA]);
  assert.deepEqual(hub.sent("qq-official", "bot-b"), [msgB]);
  assert.equal(hub.sendCount("qq-official", "bot-a"), 1);
  assert.equal(hub.sendCount("qq-official", "bot-b"), 1);

  await host.dispose();
  assert.equal(adapterA.bot.closed, true);
  assert.equal(adapterB.bot.closed, true);
  assert.equal(host.ctx.has("adapter.qq-official.bot-a@1"), false);
});

test("cross-platform accounts register separate services and route records only to their platform", async () => {
  const hub = makeHub();
  const host = createTestHost();
  host.load(hub.module);

  const adapterD = hub.adapter("dsh", "bot-d");
  assert.equal(host.ctx.get("adapter.dsh@1"), adapterD.bot);
  assert.equal(host.ctx.get("adapter.dsh.bot-d@1"), adapterD.bot);
  assert.equal(host.ctx.get("adapter.dsh.bot-d.capabilities@1"), adapterD.capabilities);
  assert.notEqual(host.ctx.get("adapter.dsh@1"), host.ctx.get("adapter.qq-official@1"));

  const groupMsg = hub.inbound.groupAt({
    platform: "dsh",
    botId: "bot-d",
    id: "g1",
    content: "ping",
    sender: "u9",
    groupId: "grp-9",
  });
  assert.deepEqual(groupMsg.channel, { id: "grp-9", type: "group" });
  assert.equal(groupMsg.platform, "dsh");

  await assert.rejects(() => adapterD.bot.send(groupMsg), /dsh send boom/);
  assert.equal(hub.sendCount("dsh", "bot-d"), 0);
  assert.deepEqual(hub.sent("qq-official", "bot-a"), []);

  const qqMsg = hub.inbound.c2c({
    platform: "qq-official",
    botId: "bot-a",
    id: "m1",
    content: "hi",
    sender: "u1",
  });
  await hub.adapter("qq-official", "bot-a").bot.send(qqMsg);
  assert.deepEqual(hub.sent("dsh", "bot-d"), []);
  assert.deepEqual(hub.sent("qq-official", "bot-a"), [qqMsg]);

  await host.dispose();
  assert.equal(adapterD.bot.closed, true);
});

test("hub rejects unknown account lookups and single-bot adapter keeps its existing behavior", async () => {
  const hub = makeHub();
  assert.throws(() => hub.adapter("qq-official", "missing"), /sandbox-hub: unknown account qq-official\/missing/);
  assert.throws(() => hub.sent("dsh", "bot-a"), /unknown account dsh\/bot-a/);

  const single = createSandboxAdapter({ appId: "solo" });
  const host = createTestHost();
  host.load(single.module);
  assert.equal(host.ctx.get("adapter.qq-official@1"), single.bot);
  assert.equal(host.ctx.get("adapter.qq-official.solo@1"), undefined);
  assert.equal(host.ctx.get("adapter.qq-official.capabilities@1").maxTextLen, 2000);
  await host.dispose();
  assert.equal(single.bot.closed, true);
});

test("hub install works directly on a Context and respects generic-first semantics", async () => {
  const hub = makeHub();
  const host = createTestHost();
  hub.install(host.ctx);
  assert.equal(host.ctx.get("adapter.qq-official@1"), hub.adapter("qq-official", "bot-a").bot);
  assert.equal(host.ctx.get("adapter.dsh@1"), hub.adapter("dsh", "bot-d").bot);
  assert.equal(host.ctx.get("adapter.qq-official.bot-b@1"), hub.adapter("qq-official", "bot-b").bot);
  await host.dispose();
});
