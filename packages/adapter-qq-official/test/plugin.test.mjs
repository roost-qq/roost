// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../../kernel/src/index.ts";
import { createQQOfficialSpec, qqOfficialModule } from "../src/index.ts";

const APP_ID = "app-test";
const SECRET = "secret-test-value";
const TOKEN = "tok-test";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMockFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/getAppAccessToken")) {
      return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
    }
    if (url.endsWith("/gateway")) return jsonResponse({ url: "wss://gateway.test/ws" });
    if (url.includes("/messages")) return jsonResponse({ id: "sent-1" });
    return jsonResponse({ message: "not found" }, 404);
  };
  return { calls, fetchImpl };
}

function createFakeSockets() {
  const sockets = [];
  const factory = (url) => {
    const listeners = { open: [], message: [], close: [], error: [] };
    const socket = {
      url,
      sent: [],
      closed: false,
      closeCalls: 0,
      send(data) {
        socket.sent.push(JSON.parse(data));
      },
      close() {
        socket.closeCalls += 1;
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
  factory.sockets = sockets;
  return factory;
}

async function waitFor(predicate, attempts = 100) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("condition was not met in time");
}

function runtime() {
  return {
    log() {},
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) },
    emitMessage() {},
  };
}

test("qqOfficialModule registers bot and capabilities and emits inbound messages", async () => {
  const ctx = createContext();
  const received = [];
  ctx.on("message.received", (message) => received.push(message));
  const { fetchImpl } = createMockFetch();
  const socketFactory = createFakeSockets();
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    socketFactory,
  });
  await waitFor(() => fiber.state === "ACTIVE");

  const bot = ctx.get("adapter.qq-official@1");
  assert.equal(typeof bot.send, "function");
  assert.equal(typeof bot.close, "function");
  assert.equal(bot.id, APP_ID);
  const capabilities = ctx.get("adapter.qq-official.capabilities@1");
  assert.equal(capabilities.maxTextLen, 2000);
  assert.equal(capabilities.rateLimit, 5);
  assert.equal(socketFactory.sockets.length, 1);
  assert.equal(socketFactory.sockets[0].url, "wss://gateway.test/ws");

  socketFactory.sockets[0].emitMessage({
    op: 0,
    s: 1,
    t: "C2C_MESSAGE_CREATE",
    d: { id: "m-in", content: "ping", timestamp: 123, author: { user_openid: "u-1" } },
  });
  await waitFor(() => received.length === 1);
  assert.deepEqual(received[0], {
    id: "m-in",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: "u-1", type: "private" },
    sender: { id: "u-1" },
    segments: [{ type: "text", text: "ping" }],
    timestamp: 123,
  });

  const sent = await bot.send({
    id: "out-1",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: "u-1", type: "private" },
    sender: { id: APP_ID },
    segments: [{ type: "text", text: "pong" }],
    timestamp: 1,
  });
  assert.deepEqual(sent, { id: "sent-1" });

  const socket = socketFactory.sockets[0];
  await ctx.dispose();
  assert.equal(socket.closed, true);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(ctx.get("adapter.qq-official@1"), undefined);
});

test("qqOfficialModule routes group messages to the group endpoint", async () => {
  const ctx = createContext();
  const { calls, fetchImpl } = createMockFetch();
  const socketFactory = createFakeSockets();
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    socketFactory,
  });
  await waitFor(() => fiber.state === "ACTIVE");
  const bot = ctx.get("adapter.qq-official@1");
  // Record the inbound group message first so the explicit reply target is
  // tracked (the tracker update happens synchronously on dispatch).
  socketFactory.sockets[0].emitMessage({
    op: 0,
    s: 1,
    t: "GROUP_AT_MESSAGE_CREATE",
    d: { id: "in-9", content: "ping", timestamp: 1, group_openid: "group-9", author: { member_openid: "u-9" } },
  });
  const result = await bot.send({
    id: "out-2",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: "group-9", type: "group" },
    sender: { id: APP_ID },
    segments: [
      { type: "reply", messageId: "in-9" },
      { type: "text", text: "group reply" },
    ],
    timestamp: 1,
  });
  assert.deepEqual(result, { id: "sent-1" });
  const messageCall = calls.find((call) => call.url.includes("/messages"));
  assert.equal(messageCall.url, "https://api.sgroup.qq.com/v2/groups/group-9/messages");
  assert.equal(messageCall.init.headers.Authorization, `QQBot ${TOKEN}`);
  assert.deepEqual(messageCall.body, { content: "group reply", msg_type: 0, msg_id: "in-9", msg_seq: 1 });
  await ctx.dispose();
  assert.equal(socketFactory.sockets[0].closed, true);
});

test("createQQOfficialSpec exposes adapter metadata and validates config", async () => {
  const spec = createQQOfficialSpec();
  assert.equal(spec.platform, "qq-official");
  assert.equal(spec.name, "adapter-qq-official");
  assert.deepEqual(spec.events, ["message.received"]);
  await assert.rejects(() => spec.connect({ appId: "", clientSecret: SECRET }, runtime()), /appId is required/);
  await assert.rejects(() => spec.connect({ appId: APP_ID, clientSecret: "" }, runtime()), /clientSecret is required/);
  await assert.rejects(
    () =>
      spec.connect(
        { appId: APP_ID, clientSecret: SECRET, wsUrl: "ws://gateway.test/ws" },
        runtime(),
      ),
    /wss:\/\//,
  );
});

function createDeferredGatewayFetch() {
  let resolveGateway;
  let gatewayRequested = false;
  const gatewayGate = new Promise((resolve) => {
    resolveGateway = resolve;
  });
  const fetchImpl = async (url) => {
    if (url.endsWith("/getAppAccessToken")) {
      return jsonResponse({ access_token: TOKEN, expires_in: 7200 });
    }
    if (url.endsWith("/gateway")) {
      gatewayRequested = true;
      await gatewayGate;
      return jsonResponse({ url: "wss://gateway.test/ws" });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  return {
    fetchImpl,
    gatewayRequested: () => gatewayRequested,
    resolveGateway: () => resolveGateway(),
  };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("createQQOfficialSpec uses configured wsUrl and defaults spec options", async () => {
  const { fetchImpl } = createMockFetch();
  const socketFactory = createFakeSockets();
  const spec = createQQOfficialSpec({ appId: APP_ID, clientSecret: SECRET });
  const bot = await spec.connect(
    { appId: APP_ID, clientSecret: SECRET, wsUrl: "wss://custom.test/ws", fetchImpl, socketFactory },
    runtime(),
  );
  assert.equal(socketFactory.sockets[0].url, "wss://custom.test/ws");
  await bot.close();
  assert.equal(socketFactory.sockets[0].closed, true);
});

test("qqOfficialModule closes a late connection and registers nothing when unloaded before connect completes", async () => {
  const ctx = createContext();
  const deferred = createDeferredGatewayFetch();
  const socketFactory = createFakeSockets();
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl: deferred.fetchImpl,
    socketFactory,
  });
  await waitFor(() => deferred.gatewayRequested());
  assert.equal(fiber.state, "LOADING");
  await ctx.dispose();
  assert.equal(fiber.state, "DISPOSED");
  deferred.resolveGateway();
  await settle();
  assert.equal(socketFactory.sockets.length, 1);
  assert.equal(socketFactory.sockets[0].closed, true);
  assert.equal(socketFactory.sockets[0].closeCalls, 1);
  assert.equal(ctx.get("adapter.qq-official@1"), undefined);
  assert.equal(ctx.get("adapter.qq-official.capabilities@1"), undefined);
  await ctx.dispose();
  assert.equal(socketFactory.sockets[0].closeCalls, 1);
});

test("qqOfficialModule cleans up and rejects ready when connect fails", async () => {
  const ctx = createContext();
  const socketFactory = createFakeSockets();
  const fetchImpl = async (url) => {
    if (url.endsWith("/getAppAccessToken")) return jsonResponse({ message: "bad credentials" }, 401);
    return jsonResponse({ message: "not found" }, 404);
  };
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    socketFactory,
  });
  await assert.rejects(() => fiber.ready, /QQ access token failed: HTTP 401/);
  assert.equal(fiber.state, "DISPOSED");
  assert.equal(socketFactory.sockets.length, 0);
  assert.equal(ctx.get("adapter.qq-official@1"), undefined);
  await ctx.dispose();
  await ctx.dispose();
});

test("qqOfficialModule disposes idempotently and never re-registers services", async () => {
  const ctx = createContext();
  const { fetchImpl } = createMockFetch();
  const socketFactory = createFakeSockets();
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    socketFactory,
  });
  await waitFor(() => fiber.state === "ACTIVE");
  const socket = socketFactory.sockets[0];
  await ctx.dispose();
  await ctx.dispose();
  await fiber.dispose();
  assert.equal(socket.closed, true);
  assert.equal(socket.closeCalls, 1);
  assert.equal(ctx.get("adapter.qq-official@1"), undefined);
  assert.equal(ctx.get("adapter.qq-official.capabilities@1"), undefined);
});

test("qqOfficialModule declares recall as unsupported", async () => {
  const ctx = createContext();
  const { fetchImpl } = createMockFetch();
  const socketFactory = createFakeSockets();
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    socketFactory,
  });
  await waitFor(() => fiber.state === "ACTIVE");
  const capabilities = ctx.get("adapter.qq-official.capabilities@1");
  assert.equal(capabilities.recall, false);
  await ctx.dispose();
});

test("qqOfficialModule closes the bot when registering services fails", async () => {
  const ctx = createContext();
  const existing = { id: "existing" };
  ctx.provide("adapter.qq-official@1", existing);
  const { fetchImpl } = createMockFetch();
  const socketFactory = createFakeSockets();
  const fiber = ctx.plugin(qqOfficialModule, {
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    socketFactory,
  });
  await assert.rejects(() => fiber.ready, /already provided/);
  assert.equal(socketFactory.sockets.length, 1);
  assert.equal(socketFactory.sockets[0].closed, true);
  assert.equal(socketFactory.sockets[0].closeCalls, 1);
  assert.equal(ctx.get("adapter.qq-official@1"), existing);
  assert.equal(ctx.get("adapter.qq-official.capabilities@1"), undefined);
  await ctx.dispose();
});
