// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { CONTRACTS } from "@roost/sdk";
import { AGENT_SERVICE, createMetrics, executeCommand, resolveConfig } from "../src/index.ts";
import {
  createAgentEnv,
  createFakeAi,
  createFakeKv,
  createMemorySession,
  textMessage,
  waitUntil,
} from "./helpers.mjs";

const owner = { owners: ["qq-official:owner1"], admins: ["admin1"] };

function groupMsg(text, sender = "u1", overrides = {}) {
  return textMessage(text, {
    channel: { id: "g1", type: "group" },
    sender: { id: sender },
    ...overrides,
  });
}

function replyText(message) {
  return message.segments.find((segment) => segment.type === "text")?.text;
}

function groupReply(id, text) {
  return [
    { type: "reply", messageId: id },
    { type: "text", text },
  ];
}

test("/help is available to members and never enters history or calls the model", async () => {
  const ai = createFakeAi(() => "should not run");
  const env = createAgentEnv({ ai });
  try {
    env.emit(groupMsg("/help"));
    await env.settle();
    assert.equal(ai.calls.length, 0);
    assert.equal(env.adapter.sent.length, 1);
    const text = replyText(env.adapter.sent[0]);
    assert.ok(text.includes("/reset"));
    assert.deepEqual(env.adapter.sent[0].segments[0], { type: "reply", messageId: "m1" });
    assert.ok(text.includes("/status"));
    assert.ok(text.includes("/on"));
    assert.ok(text.includes("/off"));
    assert.ok(text.includes("群透传=mention"));
    const history = await env.session.service.history(env.agent.resolveScope(groupMsg("x")));
    assert.equal(history.length, 0);
    assert.equal(env.metrics.snapshot().commandHandled, 1);
    assert.equal(env.metrics.snapshot().triggered, 0);
    assert.ok(env.logs.some((line) => line.includes("event=\"command\"") && line.includes("help")));
  } finally {
    await env.ctx.dispose();
  }
});

test("/reset in private resets only the current peer scope and /new is an alias", async () => {
  const ai = createFakeAi(() => "answer");
  const env = createAgentEnv({ ai });
  try {
    const u1 = textMessage("a", { id: "m1", sender: { id: "u1" }, channel: { id: "u1", type: "private" } });
    const u2 = textMessage("b", { id: "m2", sender: { id: "u2" }, channel: { id: "u2", type: "private" } });
    env.emit(u1);
    env.emit(u2);
    await env.settle();
    const scope1 = env.agent.resolveScope(u1);
    const scope2 = env.agent.resolveScope(u2);
    const before = ai.calls.length;
    env.emit(textMessage("/reset", { id: "m3", sender: { id: "u1" }, channel: { id: "u1", type: "private" } }));
    await env.settle();
    assert.equal(ai.calls.length, before);
    assert.deepEqual(env.adapter.sent.at(-1).segments, [{ type: "text", text: "已重置当前会话历史。" }]);
    assert.equal((await env.session.service.history(scope1)).length, 0);
    assert.equal((await env.session.service.history(scope2)).length, 2);
    env.emit(textMessage("/new", { id: "m4", sender: { id: "u2" }, channel: { id: "u2", type: "private" } }));
    await env.settle();
    assert.equal((await env.session.service.history(scope2)).length, 0);
  } finally {
    await env.ctx.dispose();
  }
});

test("/reset in group requires owner/admin; allowSelfReset=false restricts private too", async () => {
  const ai = createFakeAi(() => "answer");
  const env = createAgentEnv({ ai, config: { access: owner } });
  try {
    env.emit(groupMsg("hello", "u1", { id: "m1" }));
    await env.settle();
    const scope = env.agent.resolveScope(groupMsg("x"));
    assert.equal((await env.session.service.history(scope)).length, 2);
    env.emit(groupMsg("/reset", "u1", { id: "m2" }));
    await env.settle();
    assert.ok(replyText(env.adapter.sent.at(-1)).includes("无权限"));
    assert.equal((await env.session.service.history(scope)).length, 2);
    env.emit(groupMsg("/reset", "owner1", { id: "m3" }));
    await env.settle();
    assert.deepEqual(env.adapter.sent.at(-1).segments, groupReply("m3", "已重置当前会话历史。"));
    assert.equal((await env.session.service.history(scope)).length, 0);
  } finally {
    await env.ctx.dispose();
  }

  const strict = createAgentEnv({ config: { allowSelfReset: false } });
  try {
    strict.emit(textMessage("/reset", { sender: { id: "u1" }, channel: { id: "u1", type: "private" } }));
    await strict.settle();
    assert.ok(replyText(strict.adapter.sent.at(-1)).includes("无权限"));
  } finally {
    await strict.ctx.dispose();
  }
});

test("/status is owner/admin only, shows scope/state and redacts secrets", async () => {
  const env = createAgentEnv({
    aiHandler: () => "ok",
    config: {
      access: owner,
      model: "model-hidden-secret",
      secrets: ["hidden-secret"],
      maxMessages: 12,
      maxChars: 900,
    },
  });
  try {
    env.emit(groupMsg("hi", "u1", { id: "m1" }));
    await env.settle();
    env.emit(groupMsg("/status", "u1", { id: "m2" }));
    await env.settle();
    assert.ok(replyText(env.adapter.sent.at(-1)).includes("无权限"));

    env.emit(groupMsg("/status", "admin1", { id: "m3" }));
    await env.settle();
    const text = replyText(env.adapter.sent.at(-1));
    assert.ok(text.includes("作用域: scp2_"));
    assert.ok(text.includes("maxMessages=12"));
    assert.ok(text.includes("maxChars=900"));
    assert.ok(text.includes("群开关: 开启"));
    assert.ok(text.includes("历史 2 条"));
    assert.ok(text.includes("model-***"));
    assert.equal(text.includes("hidden-secret"), false);
    assert.ok(text.includes("commandHandled="));
  } finally {
    await env.ctx.dispose();
  }
});

test("/on and /off toggle group switch, require privileges and gate normal replies", async () => {
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({ ai, config: { access: owner } });
  try {
    env.emit(groupMsg("/off", "u1", { id: "m1" }));
    await env.settle();
    assert.ok(replyText(env.adapter.sent.at(-1)).includes("无权限"));
    env.emit(groupMsg("still on", "u1", { id: "m2" }));
    await env.settle();
    assert.equal(ai.calls.length, 1);

    env.emit(groupMsg("/off", "owner1", { id: "m3" }));
    await env.settle();
    assert.deepEqual(env.adapter.sent.at(-1).segments, groupReply("m3", "本群对话已关闭。"));

    const callsBefore = ai.calls.length;
    env.emit(groupMsg("blocked member", "u1", { id: "m4" }));
    env.emit(groupMsg("blocked owner", "owner1", { id: "m5" }));
    await env.settle();
    assert.equal(ai.calls.length, callsBefore);
    assert.equal(env.metrics.snapshot().ignoredByReason["group-disabled"], 2);

    env.emit(groupMsg("/on", "owner1", { id: "m6" }));
    await env.settle();
    assert.deepEqual(env.adapter.sent.at(-1).segments, groupReply("m6", "本群对话已开启。"));
    env.emit(groupMsg("back", "u1", { id: "m7" }));
    await env.settle();
    assert.equal(ai.calls.length, callsBefore + 1);
  } finally {
    await env.ctx.dispose();
  }

  const privateEnv = createAgentEnv({ config: { access: owner } });
  try {
    privateEnv.emit(textMessage("/off", { sender: { id: "owner1" } }));
    await privateEnv.settle();
    assert.deepEqual(privateEnv.adapter.sent.at(-1).segments, [{ type: "text", text: "私聊会话无需切换群开关。" }]);
  } finally {
    await privateEnv.ctx.dispose();
  }
});

test("group switch persists through storage.kv across module instances", async () => {
  const kv = createFakeKv();
  const ai1 = createFakeAi(() => "ok");
  const first = createAgentEnv({ ai: ai1, kv, config: { access: owner } });
  try {
    first.emit(groupMsg("/off", "owner1", { id: "m1" }));
    await first.settle();
    assert.deepEqual(first.adapter.sent.at(-1).segments, groupReply("m1", "本群对话已关闭。"));
  } finally {
    await first.ctx.dispose();
  }

  const ai2 = createFakeAi(() => "ok");
  const second = createAgentEnv({ ai: ai2, kv, config: { access: owner } });
  try {
    second.emit(groupMsg("hello", "u1", { id: "m2" }));
    await second.settle();
    assert.equal(ai2.calls.length, 0);
    assert.equal(second.metrics.snapshot().ignoredByReason["group-disabled"], 1);
    second.emit(groupMsg("/on", "owner1", { id: "m3" }));
    await second.settle();
    second.emit(groupMsg("hello again", "u1", { id: "m4" }));
    await second.settle();
    assert.equal(ai2.calls.length, 1);
  } finally {
    await second.ctx.dispose();
  }
});

test("/off and /on report explicit failure without claiming success when kv persistence fails", async () => {
  const kv = createFakeKv();
  kv.set = async () => {
    throw new Error("kv set failed");
  };
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({ ai, kv, config: { access: owner } });
  try {
    env.emit(groupMsg("/off", "owner1", { id: "m1" }));
    await env.settle();
    const offText = replyText(env.adapter.sent.at(-1));
    assert.ok(offText.includes("关闭群对话失败"));
    assert.ok(offText.includes("未生效"));
    assert.equal(offText.includes("已关闭"), false);
    env.emit(groupMsg("still active", "u1", { id: "m2" }));
    await env.settle();
    assert.equal(ai.calls.length, 1);

    env.emit(groupMsg("/on", "owner1", { id: "m3" }));
    await env.settle();
    const onText = replyText(env.adapter.sent.at(-1));
    assert.ok(onText.includes("开启群对话失败"));
    assert.ok(onText.includes("未生效"));
    assert.equal(onText.includes("已开启"), false);
  } finally {
    await env.ctx.dispose();
  }
});

test("group disabled via /off stays disabled when kv reads later fail", async () => {
  const kv = createFakeKv();
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({ ai, kv, config: { access: owner } });
  try {
    env.emit(groupMsg("/off", "owner1", { id: "m1" }));
    await env.settle();
    assert.deepEqual(env.adapter.sent.at(-1).segments, groupReply("m1", "本群对话已关闭。"));
    assert.equal(kv.store.get('agent-command\u001fgroup-switch:v2:["qq-official","app1","g1"]'), "0");
    kv.get = async () => {
      throw new Error("kv get failed");
    };
    env.emit(groupMsg("blocked", "u1", { id: "m2" }));
    await env.settle();
    assert.equal(ai.calls.length, 0);
    assert.equal(env.metrics.snapshot().ignoredByReason["group-disabled"], 1);
  } finally {
    await env.ctx.dispose();
  }
});

test("kv read failure without last-known state fails closed for groups and warns once", async () => {
  const kv = createFakeKv();
  kv.get = async () => {
    throw new Error("kv get failed");
  };
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({ ai, kv, config: { access: owner, groupDefaultEnabled: true } });
  try {
    env.emit(groupMsg("hello", "u1", { id: "m1" }));
    await env.settle();
    assert.equal(ai.calls.length, 0);
    assert.equal(env.metrics.snapshot().ignoredByReason["group-disabled"], 1);
    env.emit(groupMsg("hello again", "u1", { id: "m2" }));
    await env.settle();
    assert.equal(ai.calls.length, 0);
    assert.equal(env.logs.filter((line) => line.includes("storage-fallback")).length, 1);
  } finally {
    await env.ctx.dispose();
  }
});

test("another platform cannot spoof a qualified owner identity to run /off", async () => {
  const kv = createFakeKv();
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({
    platform: "web",
    ai,
    kv,
    config: { access: { owners: ["qq-official:admin"] } },
  });
  try {
    env.emit(
      textMessage("/off", {
        id: "m1",
        platform: "web",
        channel: { id: "g1", type: "group" },
        sender: { id: "qq-official:admin" },
      }),
    );
    await env.settle();
    const text = replyText(env.adapter.sent.at(-1));
    assert.ok(text.includes("无权限"));
    assert.equal(text.includes("已关闭"), false);
    assert.equal(kv.store.size, 0);
    env.emit(
      textMessage("!hello", {
        id: "m2",
        platform: "web",
        channel: { id: "g1", type: "group" },
        sender: { id: "u1" },
      }),
    );
    await env.settle();
    assert.equal(ai.calls.length, 1);
  } finally {
    await env.ctx.dispose();
  }
});

test("plain-id owner keeps cross-platform /off behavior", async () => {
  const kv = createFakeKv();
  const env = createAgentEnv({ platform: "web", kv, config: { access: { owners: ["admin"] } } });
  try {
    env.emit(
      textMessage("/off", {
        id: "m1",
        platform: "web",
        channel: { id: "g1", type: "group" },
        sender: { id: "admin" },
      }),
    );
    await env.settle();
    assert.deepEqual(env.adapter.sent.at(-1).segments, groupReply("m1", "本群对话已关闭。"));
    assert.equal(kv.store.get('agent-command\u001fgroup-switch:v2:["web","app1","g1"]'), "0");
  } finally {
    await env.ctx.dispose();
  }
});

test("/status shows unknown switch state when the switch store throws", async () => {
  const result = await executeCommand("status", {
    message: groupMsg("/status", "owner1"),
    scopeId: "scp_test",
    privileged: true,
    isPrivate: false,
    config: resolveConfig({ access: owner }),
    session: undefined,
    switchStore: {
      async isEnabled() {
        throw new Error("read boom");
      },
      async setEnabled() {},
    },
    metrics: createMetrics(),
  });
  assert.ok(result.reply.includes("群开关: 未知"));
  assert.ok(result.reply.includes("历史 未知 条"));
});

test("blacklist/whitelist are evaluated before commands and triggers", async () => {
  const ai = createFakeAi(() => "ok");
  const env = createAgentEnv({
    ai,
    config: {
      access: {
        owners: ["owner1"],
        blacklist: { users: ["blocked"], groups: ["bad-group"] },
        whitelist: { users: ["allowed", "owner1"], groups: ["g1", "bad-group"] },
      },
    },
  });
  try {
    env.emit(groupMsg("hi", "blocked", { id: "m1" }));
    env.emit(groupMsg("/help", "blocked", { id: "m2" }));
    env.emit(groupMsg("hi", "other", { id: "m3" }));
    env.emit(groupMsg("hi", "allowed", { id: "m4", channel: { id: "g2", type: "group" } }));
    env.emit(groupMsg("hi", "allowed", { id: "m5", channel: { id: "bad-group", type: "group" } }));
    await env.settle();
    assert.equal(ai.calls.length, 0);
    assert.equal(env.adapter.sent.length, 0);
    const snapshot = env.metrics.snapshot();
    assert.equal(snapshot.ignoredByReason["blacklist-user"], 2);
    assert.equal(snapshot.ignoredByReason["whitelist-user"], 1);
    assert.equal(snapshot.ignoredByReason["whitelist-group"], 1);
    assert.equal(snapshot.ignoredByReason["blacklist-group"], 1);
    assert.equal(snapshot.commandHandled, 0);

    env.emit(groupMsg("hi", "allowed", { id: "m6" }));
    await env.settle();
    assert.equal(ai.calls.length, 1);
  } finally {
    await env.ctx.dispose();
  }
});

test("command failures are reported without crashing and /status tolerates stats errors", async () => {
  const session = createMemorySession();
  const env = createAgentEnv({ session, config: { access: owner } });
  try {
    session.service.failures.reset = 1;
    env.emit(textMessage("/reset", { sender: { id: "owner1" }, channel: { id: "owner1", type: "private" } }));
    await env.settle();
    assert.deepEqual(env.adapter.sent.at(-1).segments, [{ type: "text", text: "重置当前会话失败，请稍后再试。" }]);

    session.service.failures.stats = 1;
    env.emit(groupMsg("/status", "owner1", { id: "m2" }));
    await env.settle();
    assert.ok(replyText(env.adapter.sent.at(-1)).includes("历史 未知 条"));
  } finally {
    await env.ctx.dispose();
  }
});

test("metrics snapshot is a defensive copy and service exposes resolveScope/whenIdle", async () => {
  const env = createAgentEnv();
  try {
    const snapshot = env.metrics.snapshot();
    snapshot.received = 999;
    snapshot.ignoredByReason.tampered = 1;
    assert.equal(env.metrics.snapshot().received, 0);
    assert.equal(env.metrics.snapshot().ignoredByReason.tampered, undefined);
    const message = textMessage("hi");
    const scope = env.agent.resolveScope(message);
    assert.ok(scope.startsWith("scp2_"));
    assert.equal(env.ctx.get(CONTRACTS.session) !== undefined, true);
    assert.equal(env.ctx.get(AGENT_SERVICE).name, "agent-command");
    env.emit(message);
    await waitUntil(() => env.adapter.sent.length === 1);
  } finally {
    await env.ctx.dispose();
  }
});
