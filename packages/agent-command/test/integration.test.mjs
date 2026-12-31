// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { hostNodeModule } from "@roost/host-node";
import { sessionBuiltinModule } from "@roost/session-builtin";
import { storageSqliteModule } from "@roost/storage-sqlite";
import { AGENT_SERVICE, METRICS_SERVICE, agentCommandModule } from "../src/index.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../src/config.ts";
import { createFakeAdapter, createFakeAi, textMessage } from "./helpers.mjs";

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-agent-command-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function startReal(dir, options = {}) {
  const ctx = createContext();
  ctx.plugin(hostNodeModule, { dataDir: dir });
  ctx.plugin(sessionBuiltinModule, { file: "sessions.db" });
  ctx.plugin(storageSqliteModule, { file: "storage.db" });
  const adapter = options.adapter ?? createFakeAdapter();
  const ai = options.ai ?? createFakeAi(() => "real-reply");
  ctx.provide("adapter.qq-official@1", adapter.bot);
  ctx.provide("adapter.qq-official.capabilities@1", adapter.capabilities);
  ctx.provide(CONTRACTS.aiChat, ai.ai ?? ai);
  const logs = [];
  ctx.plugin(agentCommandModule, { logger: (line) => logs.push(line), ...(options.config ?? {}) });
  return {
    ctx,
    adapter,
    ai,
    logs,
    agent: ctx.get(AGENT_SERVICE),
    metrics: ctx.get(METRICS_SERVICE),
    async settle() {
      await ctx.get(AGENT_SERVICE).whenIdle();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("real session-builtin + host-node integration preserves history across cold start", async () => {
  await withTempDir(async (dir) => {
    const ai1 = createFakeAi((request) => `reply:${request.messages.at(-1).content}`);
    const first = startReal(dir, { ai: ai1 });
    try {
      first.ctx.emit("message.received", textMessage("first", { id: "m1" }));
      await first.settle();
      assert.equal(first.adapter.sent.length, 1);
      assert.deepEqual(first.adapter.sent[0].segments, [{ type: "text", text: "reply:first" }]);
    } finally {
      await first.ctx.dispose();
    }

    const ai2 = createFakeAi(() => "reply:second");
    const second = startReal(dir, { ai: ai2 });
    try {
      second.ctx.emit("message.received", textMessage("second", { id: "m2" }));
      await second.settle();
      assert.equal(ai2.calls.length, 1);
      assert.deepEqual(ai2.calls[0].request.messages, [
        { role: "system", content: DEFAULT_SYSTEM_PROMPT },
        { role: "user", content: "first" },
        { role: "assistant", content: "reply:first" },
        { role: "system", content: "[context] platform=qq-official session=private:c1 sender=u1 bot=app1 modality=text" },
        { role: "user", content: "second" },
      ]);
      assert.equal(second.adapter.sent.length, 1);
    } finally {
      await second.ctx.dispose();
    }
  });
});

test("real storage-sqlite persists group switch across module instances", async () => {
  await withTempDir(async (dir) => {
    const ownerConfig = { access: { owners: ["qq-official:owner1"] } };
    const first = startReal(dir, { config: ownerConfig });
    try {
      const groupMessage = (text, sender) =>
        textMessage(text, { channel: { id: "g1", type: "group" }, sender: { id: sender } });
      first.ctx.emit("message.received", groupMessage("/off", "owner1"));
      await first.settle();
      assert.deepEqual(first.adapter.sent.at(-1).segments, [
        { type: "reply", messageId: "m1" },
        { type: "text", text: "本群对话已关闭。" },
      ]);
      const kv = first.ctx.get(CONTRACTS.storageKv);
      assert.equal(await kv.get("agent-command", 'group-switch:v2:["qq-official","app1","g1"]'), "0");
    } finally {
      await first.ctx.dispose();
    }

    const ai2 = createFakeAi(() => "should-not-run");
    const second = startReal(dir, { ai: ai2, config: ownerConfig });
    try {
      const groupMessage = (text, sender) =>
        textMessage(text, { channel: { id: "g1", type: "group" }, sender: { id: sender } });
      second.ctx.emit("message.received", groupMessage("hello", "u1"));
      await second.settle();
      assert.equal(ai2.calls.length, 0);
      assert.equal(second.metrics.snapshot().ignoredByReason["group-disabled"], 1);

      second.ctx.emit("message.received", groupMessage("/on", "owner1"));
      await second.settle();
      second.ctx.emit("message.received", groupMessage("hello again", "u1"));
      await second.settle();
      assert.equal(ai2.calls.length, 1);
      assert.equal(second.adapter.sent.at(-1).segments.find((s) => s.type === "text").text, "should-not-run");
    } finally {
      await second.ctx.dispose();
    }
  });
});

test("real integration handles QQ official group text-only @ messages and /status", async () => {
  await withTempDir(async (dir) => {
    const ai = createFakeAi(() => "group-ok");
    const env = startReal(dir, { ai, config: { access: { admins: ["admin1"] } } });
    try {
      env.ctx.emit(
        "message.received",
        textMessage("你好", { id: "g-m1", channel: { id: "g1", type: "group" }, sender: { id: "u1" } }),
      );
      await env.settle();
      assert.equal(ai.calls.length, 1);
      assert.equal(env.adapter.sent[0].segments.find((s) => s.type === "text").text, "group-ok");
      assert.deepEqual(env.adapter.sent[0].segments[0], { type: "reply", messageId: "g-m1" });

      env.ctx.emit(
        "message.received",
        textMessage("/status", { id: "g-m2", channel: { id: "g1", type: "group" }, sender: { id: "admin1" } }),
      );
      await env.settle();
      const status = env.adapter.sent.at(-1).segments.find((s) => s.type === "text").text;
      assert.ok(status.includes("群开关: 开启"));
      assert.ok(status.includes("历史 2 条"));
    } finally {
      await env.ctx.dispose();
    }
  });
});
