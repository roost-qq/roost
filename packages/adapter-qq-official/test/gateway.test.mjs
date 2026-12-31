// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { QQGateway } from "../src/index.ts";

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  function nextTask(target) {
    let best = null;
    for (const [id, task] of tasks) {
      if (task.at > target) continue;
      if (best !== null && task.at >= best.task.at) continue;
      best = { id, task };
    }
    return best;
  }

  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      let next = nextTask(target);
      while (next !== null) {
        tasks.delete(next.id);
        now = next.task.at;
        next.task.fn();
        next = nextTask(target);
      }
      now = target;
    },
    pendingDelays() {
      return [...tasks.values()].map((task) => task.at - now);
    },
  };
}

function createFakeSockets(options = {}) {
  const sockets = [];
  const factory = (url) => {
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
        if (options.deferClose) return;
        for (const fn of listeners.close) fn({});
      },
      emitClose() {
        for (const fn of listeners.close) fn({});
      },
      addEventListener(type, fn) {
        (listeners[type] ??= []).push(fn);
      },
      emitMessage(payload) {
        const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
        for (const fn of listeners.message) fn({ data: raw });
      },
    };
    sockets.push(socket);
    return socket;
  };
  factory.sockets = sockets;
  return factory;
}

function setup(options = {}) {
  const timers = createFakeTimers();
  const socketFactory = createFakeSockets();
  const dispatches = [];
  let readyCount = 0;
  const gateway = new QQGateway({
    url: "wss://gateway.test/ws",
    token: () => "tok-123",
    intents: 33554432,
    socketFactory,
    timers,
    onDispatch: (event, data) => dispatches.push({ event, data }),
    onReady: () => {
      readyCount += 1;
    },
    ...options,
  });
  return { gateway, timers, socketFactory, dispatches, readyCount: () => readyCount };
}

test("gateway sends identify after hello with token, intents and shard", async () => {
  const { gateway, socketFactory } = setup();
  await gateway.connect();
  assert.equal(gateway.connected, true);
  const socket = socketFactory.sockets[0];
  assert.equal(socket.url, "wss://gateway.test/ws");
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  assert.deepEqual(socket.sent[0], {
    op: 2,
    d: { token: "QQBot tok-123", intents: 33554432, shard: [0, 1] },
  });
  gateway.close();
});

test("gateway sends heartbeats on the hello interval with the last sequence", async () => {
  const { gateway, timers, socketFactory } = setup();
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  assert.deepEqual(socket.sent.at(-1), { op: 1, d: null });
  socket.emitMessage({ op: 0, s: 42, t: "C2C_MESSAGE_CREATE", d: { id: "m" } });
  socket.emitMessage({ op: 11 });
  timers.advance(5000);
  assert.deepEqual(socket.sent.at(-1), { op: 1, d: 42 });
  gateway.close();
});

test("gateway updates sequence, ready state and dispatch callbacks on op 0", async () => {
  const { gateway, socketFactory, dispatches, readyCount } = setup();
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  socket.emitMessage({ op: 0, s: 7, t: "READY", d: { session_id: "s1" } });
  socket.emitMessage({ op: 0, s: 8, t: "GROUP_AT_MESSAGE_CREATE", d: { id: "g1" } });
  assert.equal(gateway.ready, true);
  assert.equal(readyCount(), 1);
  assert.deepEqual(dispatches, [
    { event: "READY", data: { session_id: "s1" } },
    { event: "GROUP_AT_MESSAGE_CREATE", data: { id: "g1" } },
  ]);
  gateway.close();
});

test("gateway reconnects with exponential backoff after close, op 7 and op 9", async () => {
  const { gateway, timers, socketFactory } = setup();
  await gateway.connect();
  const first = socketFactory.sockets[0];
  first.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  first.close();
  assert.equal(gateway.connected, false);
  assert.deepEqual(timers.pendingDelays(), [1000]);
  timers.advance(1000);
  assert.equal(socketFactory.sockets.length, 2);
  const second = socketFactory.sockets[1];
  second.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  second.close();
  assert.deepEqual(timers.pendingDelays(), [2000]);
  timers.advance(2000);
  assert.equal(socketFactory.sockets.length, 3);
  const third = socketFactory.sockets[2];
  third.emitMessage({ op: 0, s: 5, t: "C2C_MESSAGE_CREATE", d: {} });
  third.emitMessage({ op: 9, d: false });
  assert.equal(third.closed, true);
  assert.deepEqual(timers.pendingDelays(), [4000]);
  timers.advance(4000);
  assert.equal(socketFactory.sockets.length, 4);
  const fourth = socketFactory.sockets[3];
  fourth.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  assert.deepEqual(fourth.sent.at(-1), { op: 1, d: null });
  fourth.emitMessage({ op: 7 });
  assert.equal(fourth.closed, true);
  assert.deepEqual(timers.pendingDelays(), [8000]);
  timers.advance(8000);
  assert.equal(socketFactory.sockets.length, 5);
  gateway.close();
});

test("gateway close stops heartbeats and reconnects", async () => {
  const { gateway, timers, socketFactory } = setup();
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  gateway.close();
  assert.equal(gateway.connected, false);
  assert.equal(gateway.ready, false);
  assert.equal(socket.closed, true);
  assert.deepEqual(timers.pendingDelays(), []);
  const sentBefore = socket.sent.length;
  timers.advance(120_000);
  assert.equal(socketFactory.sockets.length, 1);
  assert.equal(socket.sent.length, sentBefore);
  socket.emitMessage({ op: 7 });
  timers.advance(120_000);
  assert.equal(socketFactory.sockets.length, 1);
});

test("gateway waits for an async token before identifying", async () => {
  const { gateway, socketFactory } = setup({ token: () => Promise.resolve("async-tok") });
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(socket.sent[0], {
    op: 2,
    d: { token: "QQBot async-tok", intents: 33554432, shard: [0, 1] },
  });
  gateway.close();
});

test("gateway reconnects when heartbeat ACK times out and clears old timers", async () => {
  const { gateway, timers, socketFactory } = setup({ heartbeatTimeoutMs: 3000 });
  await gateway.connect();
  const first = socketFactory.sockets[0];
  first.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  assert.deepEqual(first.sent.at(-1), { op: 1, d: null });
  assert.deepEqual(timers.pendingDelays(), [3000, 5000]);
  timers.advance(3000);
  assert.equal(first.closed, true);
  assert.equal(gateway.connected, false);
  assert.equal(gateway.ready, false);
  assert.deepEqual(timers.pendingDelays(), [1000]);
  const sentAfterClose = first.sent.length;
  timers.advance(1000);
  assert.equal(socketFactory.sockets.length, 2);
  timers.advance(60_000);
  assert.equal(first.sent.length, sentAfterClose);
  gateway.close();
});

test("gateway keeps the connection when heartbeat ACK arrives before timeout", async () => {
  const { gateway, timers, socketFactory } = setup({ heartbeatTimeoutMs: 3000 });
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  socket.emitMessage({ op: 11 });
  timers.advance(3000);
  assert.equal(socket.closed, false);
  assert.equal(gateway.connected, true);
  assert.equal(socketFactory.sockets.length, 1);
  assert.deepEqual(timers.pendingDelays(), [2000]);
  gateway.close();
});

test("gateway treats any legal dispatch as liveness for the ACK timeout", async () => {
  const { gateway, timers, socketFactory } = setup({ heartbeatTimeoutMs: 3000 });
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  socket.emitMessage({ op: 0, s: 9, t: "C2C_MESSAGE_CREATE", d: {} });
  timers.advance(3000);
  assert.equal(socket.closed, false);
  assert.equal(gateway.connected, true);
  assert.equal(socketFactory.sockets.length, 1);
  gateway.close();
});

test("gateway close clears a pending heartbeat ACK timer and never reconnects", async () => {
  const { gateway, timers, socketFactory } = setup({ heartbeatTimeoutMs: 3000 });
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  assert.deepEqual(timers.pendingDelays(), [3000, 5000]);
  gateway.close();
  assert.deepEqual(timers.pendingDelays(), []);
  const sentBefore = socket.sent.length;
  timers.advance(60_000);
  assert.equal(socketFactory.sockets.length, 1);
  assert.equal(socket.sent.length, sentBefore);
});

test("gateway ignores a late close from the replaced socket during reconnect", async () => {
  const socketFactory = createFakeSockets({ deferClose: true });
  const timers = createFakeTimers();
  const dispatches = [];
  const gateway = new QQGateway({
    url: "wss://gateway.test/ws",
    token: () => "tok-123",
    intents: 33554432,
    socketFactory,
    timers,
    heartbeatTimeoutMs: 3000,
    onDispatch: (event, data) => dispatches.push({ event, data }),
  });
  await gateway.connect();
  const first = socketFactory.sockets[0];
  first.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  timers.advance(3000);
  assert.equal(first.closed, true);
  assert.deepEqual(timers.pendingDelays(), [1000]);
  timers.advance(1000);
  assert.equal(socketFactory.sockets.length, 2);
  const second = socketFactory.sockets[1];
  assert.equal(gateway.connected, true);
  first.emitClose();
  assert.deepEqual(timers.pendingDelays(), []);
  first.emitMessage({ op: 0, s: 1, t: "READY", d: {} });
  assert.equal(dispatches.length, 0);
  assert.equal(gateway.ready, false);
  assert.equal(socketFactory.sockets.length, 2);
  second.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  assert.equal(second.sent[0].op, 2);
  gateway.close();
});

test("gateway logs heartbeat ACK timeout reason without leaking the token", async () => {
  const logs = [];
  const { gateway, timers, socketFactory } = setup({
    token: () => "super-secret-token",
    heartbeatTimeoutMs: 3000,
    log: (...args) => logs.push(args.map(String).join(" ")),
  });
  await gateway.connect();
  const socket = socketFactory.sockets[0];
  socket.emitMessage({ op: 10, d: { heartbeat_interval: 5000 } });
  timers.advance(5000);
  timers.advance(3000);
  const joined = logs.join("\n");
  assert.match(joined, /heartbeat ACK timeout/);
  assert.equal(joined.includes("super-secret-token"), false);
  assert.equal(joined.includes("QQBot"), false);
  gateway.close();
});
