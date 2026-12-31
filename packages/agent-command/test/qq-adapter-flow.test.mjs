// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { AGENT_SERVICE, agentCommandModule } from "../src/index.ts";
import {
  QQ_OFFICIAL_CAPABILITIES,
  createQQOfficialSpec,
} from "../../adapter-qq-official/src/index.ts";
import { createFakeAi, createMemorySession } from "./helpers.mjs";

const START = 1_000_000;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function createFlow({ aiHandler, config = {}, sendBehavior } = {}) {
  let clock = START;
  const calls = [];
  const sockets = [];
  let messageSendCount = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/getAppAccessToken")) {
      return jsonResponse({ access_token: "tok-test", expires_in: 7200 });
    }
    if (url.endsWith("/gateway")) return jsonResponse({ url: "wss://gateway.test/ws" });
    if (url.includes("/messages")) {
      messageSendCount += 1;
      if (sendBehavior) {
        const custom = sendBehavior(messageSendCount, url, init);
        if (custom !== undefined) return custom;
      }
      return jsonResponse({ id: `sent-${messageSendCount}` });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  const socketFactory = (url) => {
    const listeners = { open: [], message: [], close: [], error: [] };
    const socket = {
      url,
      closed: false,
      send() {},
      close() {
        if (socket.closed) return;
        socket.closed = true;
        for (const fn of listeners.close) fn({});
      },
      addEventListener(type, fn) {
        (listeners[type] ??= []).push(fn);
      },
      emitMessage(payload) {
        for (const fn of listeners.message) fn({ data: JSON.stringify(payload) });
      },
    };
    sockets.push(socket);
    return socket;
  };
  const ctx = createContext();
  const session = createMemorySession();
  const ai = createFakeAi(aiHandler ?? (() => "abcdefghij"));
  ctx.provide(CONTRACTS.aiChat, ai.ai);
  ctx.provide(CONTRACTS.session, session.service);
  const runtime = {
    log() {},
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) },
    emitMessage: (message) => ctx.emit("message.received", message),
  };
  const bot = await createQQOfficialSpec().connect(
    { appId: "app1", clientSecret: "secret", fetchImpl, socketFactory, now: () => clock },
    runtime,
  );
  ctx.provide("adapter.qq-official@1", bot);
  ctx.provide("adapter.qq-official.capabilities@1", QQ_OFFICIAL_CAPABILITIES);
  const logs = [];
  ctx.plugin(agentCommandModule, { logger: (line) => logs.push(line), output: { maxTextLen: 5 }, ...config });
  const agent = ctx.get(AGENT_SERVICE);
  return {
    ctx,
    bot,
    ai,
    session,
    logs,
    sockets,
    messageCalls() {
      return calls.filter((call) => call.url.includes("/messages"));
    },
    emitGroup(id, content = "ping", member = "u1") {
      sockets[0].emitMessage({
        op: 0,
        s: 1,
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id,
          content,
          timestamp: clock,
          group_openid: "g1",
          author: { member_openid: member },
        },
      });
    },
    async settle() {
      await agent.whenIdle();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("agent-command multi-chunk group reply keeps original msg_id with incrementing msg_seq", async () => {
  const flow = await createFlow({
    aiHandler: () => "abcdefghij",
    config: { output: { maxTextLen: 5 } },
    sendBehavior: (count, url, init) => {
      if (count !== 1) return undefined;
      // Another group inbound arrives while the first chunk is in flight.
      flow.emitGroup("in-other", "noise", "app1");
      return undefined;
    },
  });
  try {
    flow.emitGroup("in-orig", "hello", "u1");
    await flow.settle();
    const messageCalls = flow.messageCalls();
    assert.equal(messageCalls.length, 2);
    assert.deepEqual(
      messageCalls.map((call) => call.body),
      [
        { content: "abcde", msg_type: 0, msg_id: "in-orig", msg_seq: 1 },
        { content: "fghij", msg_type: 0, msg_id: "in-orig", msg_seq: 2 },
      ],
    );
    assert.equal(flow.ai.calls.length, 1);
    const history = await flow.session.service.history(
      flow.ctx.get(AGENT_SERVICE).resolveScope({
        platform: "qq-official",
        botId: "app1",
        channel: { id: "g1", type: "group" },
        sender: { id: "u1" },
      }),
    );
    assert.deepEqual(history.map((entry) => [entry.role, entry.content]), [
      ["user", "hello"],
      ["assistant", "abcdefghij"],
    ]);
  } finally {
    await flow.ctx.dispose();
  }
});

const FAILED_TURN_CASES = [
  {
    name: "second-chunk rejection",
    ai: "abcdefghij",
    maxTextLen: 5,
    failAt: 2,
    expectedCalls: 2,
    deliveredChunks: 1,
    totalChunks: 2,
    seqs: [1, 2],
  },
  {
    name: "six-chunk passive-limit rejection",
    ai: "abcdefghijkl",
    maxTextLen: 2,
    failAt: 6,
    expectedCalls: 6,
    deliveredChunks: 5,
    totalChunks: 6,
    seqs: [1, 2, 3, 4, 5, 6],
  },
];

test("failed chunk delivery through the QQ adapter records status and leaves history empty", async () => {
  for (const scenario of FAILED_TURN_CASES) {
    const flow = await createFlow({
      aiHandler: () => scenario.ai,
      config: { output: { maxTextLen: scenario.maxTextLen } },
      sendBehavior: (count) => (count === scenario.failAt ? jsonResponse({ message: "rejected" }, 400) : undefined),
    });
    try {
      flow.emitGroup("in-fail", "hello", "u1");
      await flow.settle();
      const messageCalls = flow.messageCalls();
      assert.equal(messageCalls.length, scenario.expectedCalls, scenario.name);
      assert.deepEqual(messageCalls.map((call) => call.body.msg_seq), scenario.seqs, scenario.name);
      for (const call of messageCalls) assert.equal(call.body.msg_id, "in-fail", scenario.name);
      assert.deepEqual(await flow.session.service.history(flow.ctx.get(AGENT_SERVICE).resolveScope({
        platform: "qq-official",
        botId: "app1",
        channel: { id: "g1", type: "group" },
        sender: { id: "u1" },
      })), [], scenario.name);
      const failed = flow.logs.find((line) => line.includes("reply-failed"));
      assert.ok(failed, scenario.name);
      assert.ok(failed.includes(`deliveredChunks=${scenario.deliveredChunks}`), scenario.name);
      assert.ok(failed.includes(`totalChunks=${scenario.totalChunks}`), scenario.name);
      assert.ok(failed.includes('status="failed"'), scenario.name);
      assert.equal(flow.logs.join("\n").includes(scenario.ai), false, scenario.name);
    } finally {
      await flow.ctx.dispose();
    }
  }
});

test("inbound face context reaches the model and an unavailable face image degrades to stripped text outbound", async () => {
  const flow = await createFlow({ aiHandler: () => "收到【表情: 幽灵】", config: { output: { maxTextLen: 200 } } });
  try {
    flow.emitGroup(
      "in-face",
      'hi <faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0="> <faceType=4,faceId="",ext="eyJ0ZXh0IjoiW+S8keaBr10ifQ==">',
      "u1",
    );
    await flow.settle();
    // Model input sees canonical markup, never raw tags or [face:N] placeholders.
    const prompt = flow.ai.calls[0].request.messages.map((m) => m.content).join("\n");
    assert.ok(prompt.includes("【表情: 幽灵】"));
    assert.ok(prompt.includes("[表情包: 休息]"));
    assert.equal(prompt.includes("<faceType="), false);
    assert.equal(prompt.includes("[face:"), false);
    // The face image download is mocked as 404, so the face mark is stripped and
    // the body text is still delivered as a plain msg_type 0 message (no 0x14).
    const messageCalls = flow.messageCalls();
    assert.equal(messageCalls.length, 1);
    const content = messageCalls[0].body.content;
    assert.equal(content, "收到");
    assert.equal(content.includes("\u0014"), false);
    assert.equal(content.includes("【表情"), false);
    assert.equal(content.includes("[face:"), false);
    const history = await flow.session.service.history(
      flow.ctx.get(AGENT_SERVICE).resolveScope({
        platform: "qq-official",
        botId: "app1",
        channel: { id: "g1", type: "group" },
        sender: { id: "u1" },
      }),
    );
    assert.deepEqual(history.map((entry) => [entry.role, entry.content]), [
      ["user", "hi 【表情: 幽灵】 [表情包: 休息]"],
      ["assistant", "收到【表情: 幽灵】"],
    ]);
  } finally {
    await flow.ctx.dispose();
  }
});
