// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeError, createRoostRuntime } from "../src/index.ts";

const APP_ID = "qq-official-app-123";
const CLIENT_SECRET = "qq-secret-never-print-556677";
const AI_KEY = "sk-qq-runtime-ai-key-123456";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-qq-runtime-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
}

function qqEnv(dataDir, extra = {}) {
  return {
    ROOST_QQ_APP_ID: APP_ID,
    ROOST_QQ_CLIENT_SECRET: CLIENT_SECRET,
    ROOST_AI_BASE_URL: "https://ai.example.test/v1",
    ROOST_AI_API_KEY: AI_KEY,
    ROOST_AI_MODEL: "mock-model",
    ROOST_AI_MAX_RETRIES: "0",
    ROOST_DATA_DIR: dataDir,
    ...extra,
  };
}

const aiFetch = async () =>
  new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content: "qq-reply" }, finish_reason: "stop" }] }),
    { status: 200 },
  );

function makeFakeAdapterModule({ readyDeferred, failApply, captureConfig } = {}) {
  const state = { closed: 0, sent: [], ctx: undefined };
  const module = {
    name: "fake-qq-adapter",
    apply(ctx, config) {
      state.ctx = ctx;
      if (captureConfig) captureConfig(config);
      if (failApply) {
        ctx.effect(() => () => { state.closed += 1; });
        return Promise.reject(failApply);
      }
      const bot = {
        id: config.appId,
        ready: readyDeferred?.promise ?? Promise.resolve(),
        async send(message) {
          state.sent.push(message);
          return { id: message.id };
        },
        async close() {
          state.closed += 1;
        },
      };
      ctx.provide("adapter.qq-official@1", bot);
      ctx.provide("adapter.qq-official.capabilities@1", { markdown: false, maxTextLen: 2000 });
      ctx.effect(() => () => bot.close());
    },
  };
  return { module, state };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("qq runtime waits for adapter bot.ready gateway READY and returns redacted status, disposing once", async () => {
  await withTempDir(async (dataDir) => {
    const gate = deferred();
    const { module, state } = makeFakeAdapterModule({ readyDeferred: gate });
    let finished = false;
    const pending = createRoostRuntime({ env: qqEnv(dataDir), mode: "qq", adapterModule: module, fetchImpl: aiFetch, readyTimeoutMs: 1000 }).then((rt) => {
      finished = true;
      return rt;
    });
    await sleep(20);
    assert.equal(finished, false, "must not report runtime ready before gateway READY");
    gate.resolve();
    const rt = await pending;
    assert.equal(rt.status().mode, "qq");
    assert.equal(rt.status().state, "ready");
    assert.deepEqual(rt.status().adapters, ["qq"]);
    assert.equal(rt.local, undefined);
    assert.ok(!JSON.stringify(rt.status()).includes(CLIENT_SECRET));
    assert.ok(!JSON.stringify(rt.summary).includes(AI_KEY));
    await rt.ready;

    rt.ctx.emit("message.received", {
      id: "m-qq",
      platform: "qq-official",
      botId: APP_ID,
      channel: { id: "c2c-1", type: "private" },
      sender: { id: "user-1" },
      segments: [{ type: "text", text: "hi from qq" }],
      timestamp: Date.now(),
    });
    await rt.whenIdle();
    assert.equal(state.sent.length, 1, "matching QQ inbound is answered through the QQ adapter");
    assert.equal(state.sent[0].botId, APP_ID);

    rt.ctx.emit("message.received", {
      id: "m-other",
      platform: "qq-official",
      botId: "other-qq-app",
      channel: { id: "c2c-2", type: "private" },
      sender: { id: "user-2" },
      segments: [{ type: "text", text: "wrong bot" }],
      timestamp: Date.now(),
    });
    await rt.whenIdle();
    assert.equal(state.sent.length, 1, "other botId inbound must not be sent to this adapter");

    rt.ctx.emit("message.received", {
      id: "m-local-in-qq",
      platform: "local",
      botId: APP_ID,
      channel: { id: "c2c-3", type: "private" },
      sender: { id: "local-user" },
      segments: [{ type: "text", text: "local platform in qq runtime" }],
      timestamp: Date.now(),
    });
    await rt.whenIdle();
    assert.equal(state.sent.length, 1, "local platform events must not reach QQ adapter in run mode");

    await rt.dispose();
    await rt.dispose();
    assert.equal(state.closed, 1);
  });
});

test("qq runtime with real qqOfficialModule reaches READY offline and closes gateway socket on dispose", async () => {
  await withTempDir(async (dataDir) => {
    let socket;
    const socketFactory = () => {
      const listeners = { message: [] };
      socket = {
        closed: false,
        sent: [],
        send(data) {
          socket.sent.push(JSON.parse(data));
          if (socket.sent.at(-1).op === 2) {
            setTimeout(() => {
              for (const fn of listeners.message) fn({ data: JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s-1", user: { id: "bot-self" } } }) });
            }, 5);
          }
        },
        close() { socket.closed = true; },
        addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      };
      setTimeout(() => {
        for (const fn of listeners.message) fn({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
      }, 5);
      return socket;
    };
    const fetchImpl = async () =>
      new Response(JSON.stringify({ access_token: "offline-access-token", expires_in: 7200 }), { status: 200 });
    const rt = await createRoostRuntime({
      env: qqEnv(dataDir), mode: "qq",
      fetchImpl: aiFetch,
      qqOptions: {
        wsUrl: "wss://gateway.test/ws",
        tokenEndpoint: "https://bots.qq.test/getAppAccessToken",
        apiBase: "https://api.qq.test",
        fetchImpl,
        socketFactory,
      },
      readyTimeoutMs: 2000,
    });
    assert.ok(socket, "gateway socket created");
    assert.equal(socket.closed, false);
    assert.ok(socket.sent.some((p) => p.op === 2), "identify sent after HELLO");
    assert.equal(rt.status().state, "ready");
    await rt.dispose();
    assert.equal(socket.closed, true, "gateway socket closed on dispose");
    assert.equal(rt.status().state, "disposed");
  });
});

test("qq runtime offline bad credentials hit bounded READY timeout and close socket without leaking clientSecret", async () => {
  await withTempDir(async (dataDir) => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ message: `invalid secret ${CLIENT_SECRET}` }), { status: 401 });
    let socket;
    const socketFactory = () => {
      const listeners = { message: [] };
      socket = {
        closed: false,
        send() {},
        close() { socket.closed = true; },
        addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      };
      setTimeout(() => {
        for (const fn of listeners.message) fn({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
      }, 5);
      return socket;
    };
    await assert.rejects(
      () =>
        createRoostRuntime({
          env: qqEnv(dataDir),
          mode: "qq",
          fetchImpl: aiFetch,
          qqOptions: {
            wsUrl: "wss://gateway.test/ws",
            tokenEndpoint: "https://bots.qq.test/getAppAccessToken",
            fetchImpl,
            socketFactory,
          },
          readyTimeoutMs: 150,
        }),
      (error) => {
        assert.ok(error instanceof RuntimeError);
        assert.equal(error.code, "ROOST-E-RUNTIME-003");
        assert.ok(!error.message.includes(CLIENT_SECRET));
        assert.match(error.message, /timed out/);
        return true;
      },
    );
    assert.equal(socket.closed, true, "gateway socket closed after bounded timeout cleanup");

    await assert.rejects(
      () =>
        createRoostRuntime({
          env: qqEnv(`${dataDir}-2`),
          mode: "qq",
          fetchImpl: aiFetch,
          qqOptions: { wsUrl: "http://insecure-gateway.test/ws", fetchImpl },
        }),
      (error) => {
        assert.equal(error.code, "ROOST-E-RUNTIME-003");
        assert.ok(!error.message.includes(CLIENT_SECRET));
        assert.match(error.message, /gateway url must use wss:\/\//);
        return true;
      },
    );
    rmSync(`${dataDir}-2`, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
});

test("qq adapter apply failure and unready timeout release resources with redacted errors", async () => {
  await withTempDir(async (dataDir) => {
    const failing = makeFakeAdapterModule({ failApply: new Error(`gateway auth denied ${CLIENT_SECRET}`) });
    await assert.rejects(
      () => createRoostRuntime({ env: qqEnv(dataDir), mode: "qq", adapterModule: failing.module, fetchImpl: aiFetch, readyTimeoutMs: 500 }),
      (error) => error.code === "ROOST-E-RUNTIME-003" && !error.message.includes(CLIENT_SECRET),
    );
    assert.equal(failing.state.closed, 1, "failing adapter cleanup runs");

    const stuck = deferred();
    const unready = makeFakeAdapterModule({ readyDeferred: stuck });
    const dir2 = `${dataDir}-2`;
    try {
      await assert.rejects(
        () => createRoostRuntime({ env: qqEnv(dir2), mode: "qq", adapterModule: unready.module, fetchImpl: aiFetch, readyTimeoutMs: 30 }),
        (error) => error.code === "ROOST-E-RUNTIME-003" && /timed out/.test(error.message),
      );
      assert.equal(unready.state.closed, 1, "unready bot closed on timeout");
    } finally {
      stuck.resolve();
      rmSync(dir2, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
});

async function captureAdapterConfig(dataDir, { env = {}, qqOptions } = {}) {
  let captured;
  const { module } = makeFakeAdapterModule({ captureConfig: (config) => { captured = config; } });
  const rt = await createRoostRuntime({
    env: qqEnv(dataDir, env),
    mode: "qq",
    adapterModule: module,
    fetchImpl: aiFetch,
    readyTimeoutMs: 1000,
    ...(qqOptions === undefined ? {} : { qqOptions }),
  });
  return { captured, rt };
}

test("runtime passes face image mode and inline size to the QQ adapter config", async () => {
  await withTempDir(async (dataDir) => {
    const { captured, rt } = await captureAdapterConfig(dataDir, {
      env: { ROOST_QQ_FACE_IMAGES: "off", ROOST_QQ_FACE_IMAGE_SIZE: "12" },
    });
    assert.equal(captured.faceImages, "off");
    assert.equal(captured.faceImageSize, 12);
    assert.equal("faceImageDir" in captured, false);
    assert.equal(rt.summary.qqFaceImages, "off");
    assert.equal(rt.summary.qqFaceImageSize, 12);
    await rt.dispose();
  });
});

test("runtime defaults the face image size to 20 when unset", async () => {
  await withTempDir(async (dataDir) => {
    const { captured, rt } = await captureAdapterConfig(dataDir);
    assert.equal(captured.faceImageSize, 20);
    assert.equal(rt.summary.qqFaceImageSize, 20);
    await rt.dispose();
  });
});

test("runtime qqOptions face image overrides win over env defaults for tests", async () => {
  await withTempDir(async (dataDir) => {
    const { captured, rt } = await captureAdapterConfig(dataDir, {
      env: { ROOST_QQ_FACE_IMAGES: "auto" },
      qqOptions: { faceImages: "off", faceImageSize: 28 },
    });
    assert.equal(captured.faceImages, "off");
    assert.equal(captured.faceImageSize, 28);
    await rt.dispose();
  });
});
