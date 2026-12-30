// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createQQOfficialSpec } from "../src/index.ts";
import {
  MAX_PASSIVE_REPLIES,
  PASSIVE_REPLY_WINDOW_MS,
  createGroupReplyTracker,
} from "../src/reply-tracker.ts";

const APP_ID = "app-test";
const SECRET = "secret-test-value";
const TOKEN = "tok-test";
const START = 1_000_000;
const GROUP_A = "group-a";
const GROUP_B = "group-b";
const USER_1 = "u-1";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createHarness({ sendBehavior, defaults = {} } = {}) {
  let clock = START;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/getAppAccessToken")) {
      return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
    }
    if (url.endsWith("/gateway")) return jsonResponse({ url: "wss://gateway.test/ws" });
    if (url.includes("/messages")) {
      return sendBehavior ? sendBehavior(url, init) : jsonResponse({ id: "sent-1" });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  const sockets = [];
  const socketFactory = (url) => {
    const listeners = { open: [], message: [], close: [], error: [] };
    const socket = {
      url,
      sent: [],
      closed: false,
      send(data) {
        socket.sent.push(JSON.parse(data));
      },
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
  const runtime = {
    log() {},
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) },
    emitMessage() {},
  };
  return {
    calls,
    sockets,
    now: () => clock,
    setClock(value) {
      clock = value;
    },
    advance(ms) {
      clock += ms;
    },
    async connect(config = {}) {
      const spec = createQQOfficialSpec(defaults);
      return spec.connect(
        {
          appId: APP_ID,
          clientSecret: SECRET,
          fetchImpl,
          socketFactory,
          now: () => clock,
          ...config,
        },
        runtime,
      );
    },
    emitDispatch(event, d) {
      sockets[0].emitMessage({ op: 0, s: 1, t: event, d });
    },
    messageCalls() {
      return calls.filter((call) => call.url.includes("/messages"));
    },
  };
}

function groupMessage(segments, channelId = GROUP_A) {
  return {
    id: "out-1",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: channelId, type: "group" },
    sender: { id: APP_ID },
    segments,
    timestamp: START,
  };
}

function privateMessage(channelId = USER_1) {
  return {
    id: "out-2",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: channelId, type: "private" },
    sender: { id: APP_ID },
    segments: [{ type: "text", text: "private reply" }],
    timestamp: START,
  };
}

function emitGroupInbound(harness, id, groupOpenid = GROUP_A) {
  harness.emitDispatch("GROUP_AT_MESSAGE_CREATE", {
    id,
    content: "ping",
    timestamp: harness.now(),
    group_openid: groupOpenid,
    author: { member_openid: "sender-1" },
  });
}

function emitC2CInbound(harness, id, openid = USER_1) {
  harness.emitDispatch("C2C_MESSAGE_CREATE", {
    id,
    content: "ping",
    timestamp: harness.now(),
    author: { user_openid: openid },
  });
}

test("group outbound attaches latest inbound msg_id and increments automatic reply quota on success", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-1");
  const sent = await bot.send(groupMessage([{ type: "text", text: "echo" }]));
  assert.deepEqual(sent, { id: "sent-1" });
  const messageCall = harness.messageCalls()[0];
  assert.equal(messageCall.url, "https://api.sgroup.qq.com/v2/groups/group-a/messages");
  assert.deepEqual(messageCall.body, { content: "echo", msg_type: 0, msg_id: "in-1" });

  // A newer inbound message replaces the tracked msg_id and resets the automatic reply quota.
  emitGroupInbound(harness, "in-2");
  for (let i = 0; i < MAX_PASSIVE_REPLIES; i += 1) {
    await bot.send(groupMessage([{ type: "text", text: `reply-${i}` }]));
  }
  assert.deepEqual(harness.messageCalls().at(-1).body, {
    content: `reply-${MAX_PASSIVE_REPLIES - 1}`,
    msg_type: 0,
    msg_id: "in-2",
  });
  await bot.send(groupMessage([{ type: "text", text: "over-quota" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "over-quota", msg_type: 0 });
  await bot.close();
});

test("group outbound does not attach msg_id outside the 5-minute passive reply window", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-window");
  harness.advance(PASSIVE_REPLY_WINDOW_MS - 1);
  await bot.send(groupMessage([{ type: "text", text: "inside" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-window");

  harness.advance(1);
  await bot.send(groupMessage([{ type: "text", text: "at-boundary" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-window");

  harness.advance(1);
  await bot.send(groupMessage([{ type: "text", text: "expired" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "expired", msg_type: 0 });
  await bot.close();
});

test("group outbound stops attaching msg_id after MAX_PASSIVE_REPLIES automatic replies", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-limited");
  for (let i = 0; i < MAX_PASSIVE_REPLIES; i += 1) {
    await bot.send(groupMessage([{ type: "text", text: `auto-${i}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-limited");
  }
  await bot.send(groupMessage([{ type: "text", text: "auto-6" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "auto-6", msg_type: 0 });
  await bot.close();
});

test("explicit reply segment takes precedence and does not consume automatic reply quota", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-auto");
  for (let i = 0; i < MAX_PASSIVE_REPLIES + 1; i += 1) {
    await bot.send(
      groupMessage([
        { type: "reply", messageId: "explicit" },
        { type: "text", text: `explicit-${i}` },
      ]),
    );
    assert.deepEqual(harness.messageCalls().at(-1).body, {
      content: `explicit-${i}`,
      msg_type: 0,
      msg_id: "explicit",
    });
  }
  await bot.send(groupMessage([{ type: "text", text: "auto-still-available" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-auto");
  await bot.close();
});

test("C2C private messages and other groups are isolated from group passive reply tracking", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitC2CInbound(harness, "c2c-in");
  emitGroupInbound(harness, "in-a", GROUP_A);

  await bot.send(privateMessage());
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "private reply", msg_type: 0 });
  await bot.send(groupMessage([{ type: "text", text: "other group" }], GROUP_B));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "other group", msg_type: 0 });
  await bot.send(groupMessage([{ type: "text", text: "group a" }], GROUP_A));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-a");
  await bot.close();
});

test("failed group sends do not consume the automatic reply quota", async () => {
  let failures = 2;
  const harness = createHarness({
    sendBehavior: () => {
      if (failures > 0) {
        failures -= 1;
        return failures === 1 ? jsonResponse({ message: "bad request" }, 400) : Promise.reject(new Error("network down"));
      }
      return jsonResponse({ id: "sent-1" });
    },
  });
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-retry");
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(() => bot.send(groupMessage([{ type: "text", text: "will fail" }])));
    assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-retry");
  }
  for (let i = 0; i < MAX_PASSIVE_REPLIES; i += 1) {
    await bot.send(groupMessage([{ type: "text", text: `ok-${i}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-retry");
  }
  await bot.send(groupMessage([{ type: "text", text: "exhausted" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "exhausted", msg_type: 0 });
  await bot.close();
});

test("tracker guards empty ids, defaults the clock and supports spec-level now defaults", async () => {
  const tracker = createGroupReplyTracker();
  tracker.recordInbound("", "in-1");
  tracker.recordInbound(GROUP_A, "");
  assert.equal(tracker.resolveAutoReplyMsgId(GROUP_A), undefined);
  tracker.recordInbound(GROUP_A, "in-default-clock");
  assert.equal(tracker.resolveAutoReplyMsgId(GROUP_A).msgId, "in-default-clock");

  const harness = createHarness({ defaults: { now: () => START } });
  const bot = await harness.connect({ now: undefined });
  emitGroupInbound(harness, "in-defaults");
  await bot.send(groupMessage([{ type: "text", text: "defaults" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-defaults");
  await assert.rejects(
    () =>
      bot.send({
        ...groupMessage([{ type: "text", text: "bad channel" }]),
        channel: { id: "unknown", type: "channel" },
      }),
    /unsupported channel type/,
  );
  await bot.close();
});
