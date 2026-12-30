// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { AGENT_SERVICE, METRICS_SERVICE, agentCommandModule } from "../src/index.ts";
import { createFakeAdapter, createFakeAi, createMemorySession, textMessage } from "./helpers.mjs";

function baseContext() {
  const ctx = createContext();
  const adapter = createFakeAdapter();
  const ai = createFakeAi(() => "should not run");
  const session = createMemorySession();
  ctx.provide("adapter.qq-official@1", adapter.bot);
  ctx.provide("adapter.qq-official.capabilities@1", adapter.capabilities);
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  return { ctx, adapter, ai, session };
}

test("failed second install leaves no listener and keeps the first module's blacklist enforced", async () => {
  const { ctx, adapter, ai } = baseContext();
  const first = ctx.plugin(agentCommandModule, { access: { blacklist: { users: ["blocked"] } } });
  try {
    assert.throws(
      () => ctx.plugin(agentCommandModule, {}),
      /kernel: service "agent-command\.metrics@1" already provided/,
    );
    assert.equal(ctx.fibers.length, 1);
    assert.equal(ctx.get(AGENT_SERVICE)?.name, "agent-command");
    ctx.emit("message.received", textMessage("hello", { sender: { id: "blocked" } }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ai.calls.length, 0);
    assert.equal(adapter.sent.length, 0);
    const snapshot = ctx.get(METRICS_SERVICE).snapshot();
    assert.equal(snapshot.received, 1);
    assert.equal(snapshot.ignoredByReason["blacklist-user"], 1);
    await first.dispose();
  } finally {
    await ctx.dispose();
  }
});

test("apply failure at metrics registration leaves no listener or agent service", async () => {
  const { ctx, adapter, ai } = baseContext();
  const existingMetrics = { sentinel: true };
  ctx.provide(METRICS_SERVICE, existingMetrics);
  try {
    assert.throws(() => ctx.plugin(agentCommandModule, {}), /already provided/);
    assert.equal(ctx.get(AGENT_SERVICE), undefined);
    assert.equal(ctx.get(METRICS_SERVICE), existingMetrics);
    ctx.emit("message.received", textMessage("hello"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ai.calls.length, 0);
    assert.equal(adapter.sent.length, 0);
  } finally {
    await ctx.dispose();
  }
});

test("apply failure at agent registration rolls back the metrics service and listener", async () => {
  const { ctx, adapter, ai } = baseContext();
  const existingAgent = { sentinel: true };
  ctx.provide(AGENT_SERVICE, existingAgent);
  try {
    assert.throws(() => ctx.plugin(agentCommandModule, {}), /service "agent@1" already provided/);
    assert.equal(ctx.get(METRICS_SERVICE), undefined);
    assert.equal(ctx.get(AGENT_SERVICE), existingAgent);
    ctx.emit("message.received", textMessage("hello"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ai.calls.length, 0);
    assert.equal(adapter.sent.length, 0);
  } finally {
    await ctx.dispose();
  }
});

test("apply rolls back provided services in reverse order when listener registration fails", () => {
  const calls = [];
  const fakeCtx = {
    provide(name) {
      calls.push(`provide:${name}`);
      return () => calls.push(`dispose:${name}`);
    },
    on() {
      throw new Error("listen failed");
    },
    get() {
      return undefined;
    },
  };
  assert.throws(() => agentCommandModule.apply(fakeCtx, {}), /listen failed/);
  assert.deepEqual(calls, [
    `provide:${METRICS_SERVICE}`,
    `provide:${AGENT_SERVICE}`,
    `dispose:${AGENT_SERVICE}`,
    `dispose:${METRICS_SERVICE}`,
  ]);
});
