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
const GROUP_C = "group-c";
const GROUP_D = "group-d";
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
  assert.deepEqual(messageCall.body, { content: "echo", msg_type: 0, msg_id: "in-1", msg_seq: 1 });

  // A newer inbound message replaces the tracked msg_id and resets the automatic reply quota.
  emitGroupInbound(harness, "in-2");
  for (let i = 0; i < MAX_PASSIVE_REPLIES; i += 1) {
    await bot.send(groupMessage([{ type: "text", text: `reply-${i}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, i + 1);
  }
  assert.deepEqual(harness.messageCalls().at(-1).body, {
    content: `reply-${MAX_PASSIVE_REPLIES - 1}`,
    msg_type: 0,
    msg_id: "in-2",
    msg_seq: MAX_PASSIVE_REPLIES,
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
  assert.equal(harness.messageCalls().at(-1).body.msg_seq, 1);

  harness.advance(1);
  await bot.send(groupMessage([{ type: "text", text: "at-boundary" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-window");
  assert.equal(harness.messageCalls().at(-1).body.msg_seq, 2);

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
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, i + 1);
  }
  await bot.send(groupMessage([{ type: "text", text: "auto-6" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "auto-6", msg_type: 0 });
  await bot.close();
});

test("explicit replies share the passive quota and window with automatic replies", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-explicit");
  await bot.send(groupMessage([{ type: "text", text: "auto-0" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_seq, 1);
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-explicit" },
      { type: "text", text: "explicit-1" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, {
    content: "explicit-1",
    msg_type: 0,
    msg_id: "in-explicit",
    msg_seq: 2,
  });
  for (let i = 0; i < MAX_PASSIVE_REPLIES - 2; i += 1) {
    await bot.send(groupMessage([{ type: "text", text: `auto-${i}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, i + 3);
  }
  // The shared quota is exhausted: further explicit replies degrade to proactive sends.
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-explicit" },
      { type: "text", text: "explicit-over" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "explicit-over", msg_type: 0 });
  await bot.close();
});

test("explicit replies outside the window or to untracked msg_ids degrade to proactive sends", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-old");
  harness.advance(PASSIVE_REPLY_WINDOW_MS + 1);
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-old" },
      { type: "text", text: "expired" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "expired", msg_type: 0 });
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "never-seen" },
      { type: "text", text: "untracked" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "untracked", msg_type: 0 });
  // The safe failure must not have created fresh passive state for the unknown msg_id.
  await bot.send(groupMessage([{ type: "text", text: "auto-after" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_id, undefined);
  await bot.close();
});

test("explicit long replies cap passive parts at the shared quota and degrade the rest", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-long");
  // 9,015 chars split by the agent layer into 5 <=2000-char explicit chunks.
  for (let i = 0; i < 4; i += 1) {
    await bot.send(
      groupMessage([
        { type: "reply", messageId: "in-long" },
        { type: "text", text: "x".repeat(2000) },
      ]),
    );
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, i + 1);
  }
  const last = await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-long" },
      { type: "text", text: "x".repeat(1015) },
    ]),
  );
  assert.deepEqual(last, { id: "sent-1" });
  const bodies = harness.messageCalls().map((call) => call.body);
  assert.equal(bodies.length, 5);
  assert.deepEqual(bodies.map((body) => body.msg_seq), [1, 2, 3, 4, 5]);
  assert.ok(bodies.every((body) => body.msg_id === "in-long"));
  // A sixth request would exceed the official 5-per-msg_id limit: proactive without msg_id.
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-long" },
      { type: "text", text: "x".repeat(10) },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "x".repeat(10), msg_type: 0 });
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
  assert.equal(harness.messageCalls().at(-1).body.msg_seq, 1);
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
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, i + 1);
  }
  for (let i = 0; i < MAX_PASSIVE_REPLIES; i += 1) {
    await bot.send(groupMessage([{ type: "text", text: `ok-${i}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-retry");
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, i + 3);
  }
  await bot.send(groupMessage([{ type: "text", text: "exhausted" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "exhausted", msg_type: 0 });
  await bot.close();
});

test("adapter-level explicit reply under cross-group pressure degrades instead of repeating msg_seq", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-a1");
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-a1" },
      { type: "text", text: "first" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, {
    content: "first",
    msg_type: 0,
    msg_id: "in-a1",
    msg_seq: 1,
  });
  for (let i = 0; i < 1100; i += 1) emitGroupInbound(harness, `in-b${i}`, GROUP_B);
  for (let i = 0; i < 1100; i += 1) emitGroupInbound(harness, `in-c${i}`, GROUP_C);
  // A's tracked state was evicted by the 2,200-message pressure: the explicit
  // reply fails safe (proactive, no msg_id) instead of repeating msg_seq 1.
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-a1" },
      { type: "text", text: "second" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "second", msg_type: 0 });
  await bot.close();
});

test("mixed concurrent automatic and explicit sends stay within the shared 5-slot budget", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-mixed");
  const sends = [];
  for (let i = 0; i < 4; i += 1) sends.push(bot.send(groupMessage([{ type: "text", text: `auto-${i}` }])));
  for (let i = 0; i < 4; i += 1) {
    sends.push(
      bot.send(
        groupMessage([
          { type: "reply", messageId: "in-mixed" },
          { type: "text", text: `exp-${i}` },
        ]),
      ),
    );
  }
  await Promise.allSettled(sends);
  const passive = harness
    .messageCalls()
    .map((call) => call.body)
    .filter((body) => body.msg_id !== undefined);
  assert.ok(passive.length <= MAX_PASSIVE_REPLIES);
  assert.deepEqual(passive.map((body) => body.msg_seq).sort((a, b) => a - b), [1, 2, 3, 4, 5].slice(0, passive.length));
  assert.ok(passive.every((body) => body.msg_id === "in-mixed"));
  await bot.close();
});

test("tracker guards empty ids, defaults the clock and supports spec-level now defaults", async () => {
  const tracker = createGroupReplyTracker();
  tracker.recordInbound({ groupId: "", msgId: "in-1" });
  tracker.recordInbound({ groupId: GROUP_A, msgId: "" });
  assert.equal(tracker.reserveAutoReply({ groupId: GROUP_A }), undefined);
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-default-clock" });
  const reservation = tracker.reserveAutoReply({ groupId: GROUP_A });
  assert.equal(reservation.msgId, "in-default-clock");
  assert.equal(reservation.msgSeq, 1);
  reservation.commit();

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

test("concurrent group sends reserve at most five passive slots with sequential msg_seq", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-concurrent");
  const sends = Array.from({ length: 6 }, (_, index) =>
    bot.send(groupMessage([{ type: "text", text: `c-${index}` }])),
  );
  const results = await Promise.all(sends);
  assert.equal(results.length, 6);
  const bodies = harness.messageCalls().map((call) => call.body);
  for (let index = 0; index < MAX_PASSIVE_REPLIES; index += 1) {
    assert.deepEqual(bodies[index], {
      content: `c-${index}`,
      msg_type: 0,
      msg_id: "in-concurrent",
      msg_seq: index + 1,
    });
  }
  assert.deepEqual(bodies[5], { content: "c-5", msg_type: 0 });
  await bot.send(groupMessage([{ type: "text", text: "after" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "after", msg_type: 0 });
  await bot.close();
});

test("duplicate inbound msg_id neither resets quota nor extends the passive window", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-dup");
  for (let index = 0; index < 2; index += 1) {
    await bot.send(groupMessage([{ type: "text", text: `first-${index}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, index + 1);
  }
  harness.advance(100_000);
  emitGroupInbound(harness, "in-dup");
  for (let index = 0; index < 3; index += 1) {
    await bot.send(groupMessage([{ type: "text", text: `second-${index}` }]));
    assert.equal(harness.messageCalls().at(-1).body.msg_id, "in-dup");
    assert.equal(harness.messageCalls().at(-1).body.msg_seq, index + 3);
  }
  await bot.send(groupMessage([{ type: "text", text: "exhausted" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "exhausted", msg_type: 0 });

  emitGroupInbound(harness, "in-window-dup");
  harness.advance(200_000);
  emitGroupInbound(harness, "in-window-dup");
  harness.advance(100_001);
  await bot.send(groupMessage([{ type: "text", text: "expired" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "expired", msg_type: 0 });
  await bot.close();
});

test("failed concurrent reservation releases its slot for a later passive reply with monotonic msg_seq", async () => {
  let sendCount = 0;
  const harness = createHarness({
    sendBehavior: () => {
      sendCount += 1;
      if (sendCount === 1) return jsonResponse({ message: "bad request" }, 400);
      return jsonResponse({ id: `sent-${sendCount}` });
    },
  });
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-slot");
  const outcomes = await Promise.allSettled(
    Array.from({ length: 6 }, (_, index) => bot.send(groupMessage([{ type: "text", text: `slot-${index}` }]))),
  );
  assert.equal(outcomes[0].status, "rejected");
  for (let index = 1; index < 6; index += 1) assert.equal(outcomes[index].status, "fulfilled");
  const bodies = harness.messageCalls().map((call) => call.body);
  assert.deepEqual(bodies[0], { content: "slot-0", msg_type: 0, msg_id: "in-slot", msg_seq: 1 });
  for (let index = 1; index < 5; index += 1) {
    assert.deepEqual(bodies[index], {
      content: `slot-${index}`,
      msg_type: 0,
      msg_id: "in-slot",
      msg_seq: index + 1,
    });
  }
  assert.deepEqual(bodies[5], { content: "slot-5", msg_type: 0 });

  await bot.send(groupMessage([{ type: "text", text: "recovered" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, {
    content: "recovered",
    msg_type: 0,
    msg_id: "in-slot",
    msg_seq: 6,
  });
  await bot.send(groupMessage([{ type: "text", text: "exhausted" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "exhausted", msg_type: 0 });
  await bot.close();
});

test("close clears tracker state and separate msg_ids keep independent msg_seq", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-close");
  await bot.send(groupMessage([{ type: "text", text: "before-close" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_seq, 1);
  await bot.close();
  await bot.send(groupMessage([{ type: "text", text: "after-close" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "after-close", msg_type: 0 });

  const second = await harness.connect();
  // Explicit targets are untracked after reconnect (fresh process): they fail
  // safe as proactive sends instead of silently restarting msg_seq at 1.
  for (const text of ["a1", "a2", "b1"]) {
    await second.send(
      groupMessage([
        { type: "reply", messageId: text.startsWith("a") ? "explicit-a" : "explicit-b" },
        { type: "text", text },
      ]),
    );
    assert.deepEqual(harness.messageCalls().at(-1).body, { content: text, msg_type: 0 });
  }
  await second.close();
});

test("availableReplies exposes the shared quota and never re-creates state for unknown msg_ids", () => {
  const tracker = createGroupReplyTracker();
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-1" });
  assert.equal(tracker.availableReplies({ groupId: GROUP_A, msgId: "in-1" }), MAX_PASSIVE_REPLIES);
  assert.equal(tracker.availableAutoReplies({ groupId: GROUP_A }), MAX_PASSIVE_REPLIES);
  const auto = tracker.reserveAutoReply({ groupId: GROUP_A });
  assert.equal(tracker.availableReplies({ groupId: GROUP_A, msgId: "in-1" }), MAX_PASSIVE_REPLIES - 1);
  auto.commit();
  const explicit = tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-1" });
  assert.equal(explicit.msgSeq, 2);
  explicit.commit();
  assert.equal(tracker.availableReplies({ groupId: GROUP_A, msgId: "in-1" }), MAX_PASSIVE_REPLIES - 2);
  assert.equal(tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-unknown" }), undefined);
  assert.equal(tracker.availableReplies({ groupId: GROUP_A, msgId: "in-unknown" }), 0);
  tracker.clear();
  assert.equal(tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-1" }), undefined);
});

test("cache eviction under 1,024+ cross-group pressure never repeats msg_id+msg_seq and fails safe", () => {
  let clock = START;
  const tracker = createGroupReplyTracker(() => clock);
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  const first = tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" });
  assert.equal(first.msgSeq, 1);
  first.commit();
  // 1,100 + 1,100 pressure records evict both the tracked state and the dedup entry.
  for (let i = 0; i < 1100; i += 1) tracker.recordInbound({ groupId: GROUP_B, msgId: `in-b${i}` });
  for (let i = 0; i < 1100; i += 1) tracker.recordInbound({ groupId: GROUP_C, msgId: `in-c${i}` });
  // A's state was evicted: the explicit reply fails safe instead of restarting msg_seq at 1.
  assert.equal(tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" }), undefined);
  // Re-recorded after the burned window expired, the msg_id resumes the burned
  // seq watermark (2, not 1) — msg_id+msg_seq never repeats.
  clock += PASSIVE_REPLY_WINDOW_MS + 1;
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  const resumed = tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" });
  assert.ok(resumed);
  assert.equal(resumed.msgSeq, 2);
});

test("re-recorded msg_ids inside the reply window regain no passive quota after eviction", () => {
  let clock = START;
  const tracker = createGroupReplyTracker(() => clock);
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  const first = tracker.reserveAutoReply({ groupId: GROUP_A });
  first.commit();
  for (let i = 0; i < 1100; i += 1) tracker.recordInbound({ groupId: GROUP_B, msgId: `in-b${i}` });
  for (let i = 0; i < 1100; i += 1) tracker.recordInbound({ groupId: GROUP_C, msgId: `in-c${i}` });
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  // The burned record may still be inside the reply window: quota stays exhausted,
  // so neither auto nor explicit can over-send the official 5-reply limit.
  assert.equal(tracker.availableAutoReplies({ groupId: GROUP_A }), 0);
  assert.equal(tracker.reserveAutoReply({ groupId: GROUP_A }), undefined);
  assert.equal(tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" }), undefined);
  // Other groups keep their own tracked state and full quota.
  assert.equal(tracker.availableAutoReplies({ groupId: GROUP_C }), MAX_PASSIVE_REPLIES);
});

// --- 063: fail-closed passive replies when the burn cache itself overflows (#53 legacy) ---

test("063: replaying a msg_id after 3,072 pressure records never re-allocates msg_seq 1", async () => {
  let clock = START;
  const tracker = createGroupReplyTracker(() => clock);
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  const first = tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" });
  assert.equal(first.msgSeq, 1);
  first.commit();
  // 3,072 distinct msg_ids evict the tracked state, the dedup entry AND the
  // burned watermark of in-a1 while its reply window is still live.
  for (let i = 0; i < 3072; i += 1) tracker.recordInbound({ groupId: GROUP_B, msgId: `in-b${i}` });
  // Replay without re-record: the evicted state must fail safe, not re-reserve.
  assert.equal(tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" }), undefined);
  // Replay with re-record: the group is uncertain (the lost watermark may
  // still be inside the window), so the re-acquired state gains no passive
  // quota and msg_seq 1 is never handed out again.
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  assert.equal(tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" }), undefined);
  assert.equal(tracker.reserveAutoReply({ groupId: GROUP_A }), undefined);
  assert.equal(tracker.availableAutoReplies({ groupId: GROUP_A }), 0);
  assert.equal(tracker.availableReplies({ groupId: GROUP_A, msgId: "in-a1" }), 0);
  // Concurrent reservations during uncertainty all fail safe too.
  const outcomes = await Promise.all([
    tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" }),
    tracker.reserveExplicitReply({ groupId: GROUP_A, msgId: "in-a1" }),
    tracker.reserveAutoReply({ groupId: GROUP_A }),
  ]);
  assert.ok(outcomes.every((outcome) => outcome === undefined));
});

test("063: uncertainty is scoped to pressure-affected groups and expires with the window", () => {
  let clock = START;
  const tracker = createGroupReplyTracker(() => clock);
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  tracker.reserveAutoReply({ groupId: GROUP_A })?.commit();
  for (let i = 0; i < 3072; i += 1) tracker.recordInbound({ groupId: GROUP_B, msgId: `in-b${i}` });
  // A group with no prior tracked state keeps normal passive semantics.
  tracker.recordInbound({ groupId: GROUP_D, msgId: "in-d1" });
  const fresh = tracker.reserveAutoReply({ groupId: GROUP_D });
  assert.ok(fresh);
  assert.equal(fresh.msgSeq, 1);
  fresh.commit();
  // Inside the uncertainty the affected group stays fail-closed, even as the
  // re-acquired state ages.
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a1" });
  clock += 100_000;
  assert.equal(tracker.reserveAutoReply({ groupId: GROUP_A }), undefined);
  // Once the lost watermark's window must have expired, new msg_ids in the
  // affected group allocate msg_seq 1 normally again.
  clock = START + PASSIVE_REPLY_WINDOW_MS + 1;
  tracker.recordInbound({ groupId: GROUP_A, msgId: "in-a2" });
  const recovered = tracker.reserveAutoReply({ groupId: GROUP_A });
  assert.ok(recovered);
  assert.equal(recovered.msgSeq, 1);
  recovered.commit();
});

test("063: adapter-level 3,072-message pressure degrades the explicit reply to a proactive send", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-a1");
  await bot.send(groupMessage([{ type: "text", text: "first" }]));
  assert.equal(harness.messageCalls().at(-1).body.msg_seq, 1);
  for (let i = 0; i < 3072; i += 1) emitGroupInbound(harness, `in-b${i}`, GROUP_B);
  // The tracked state, dedup entry and burned watermark were all evicted while
  // the reply window was live: the explicit reply must not repeat msg_seq 1.
  await bot.send(
    groupMessage([
      { type: "reply", messageId: "in-a1" },
      { type: "text", text: "second" },
    ]),
  );
  assert.deepEqual(harness.messageCalls().at(-1).body, { content: "second", msg_type: 0 });
  // After the window expires the group recovers and allocates msg_seq 1 again.
  harness.advance(PASSIVE_REPLY_WINDOW_MS + 1);
  emitGroupInbound(harness, "in-a2");
  await bot.send(groupMessage([{ type: "text", text: "recovered" }]));
  assert.deepEqual(harness.messageCalls().at(-1).body, {
    content: "recovered",
    msg_type: 0,
    msg_id: "in-a2",
    msg_seq: 1,
  });
  await bot.close();
});
