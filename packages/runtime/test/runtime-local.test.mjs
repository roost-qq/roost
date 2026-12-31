// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACTS } from "@roost/sdk";
import { RuntimeError, createRoostRuntime, loadRuntimeConfig } from "../src/index.ts";

const API_KEY = "sk-live-fake-key-9876543210";
const QQ_SECRET = "qq-client-secret-abcdef-987654";

function withTempDirs(fn) {
  const base = mkdtempSync(join(tmpdir(), "roost-runtime-test-"));
  const cleanup = () => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  const handle = fn(base);
  if (handle && typeof handle.then === "function") return handle.finally(cleanup);
  cleanup();
  return handle;
}

function baseEnv(dataDir, extra = {}) {
  return {
    ROOST_AI_BASE_URL: "https://ai.example.test/v1",
    ROOST_AI_API_KEY: API_KEY,
    ROOST_AI_MODEL: "mock-model",
    ROOST_AI_MAX_RETRIES: "0",
    ROOST_AI_TIMEOUT_MS: "2000",
    ROOST_DATA_DIR: dataDir,
    ...extra,
  };
}

function openAiPayload(content) {
  return {
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    model: "mock-model",
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  };
}

function makeFetchMock(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const headers = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    const call = { url: String(url), headers, body, signal: init?.signal };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fn, calls };
}

function textOf(message) {
  return message.segments.filter((s) => s.type === "text").map((s) => s.text).join("");
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`test timeout waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("runtime local completes inbound->model->adapter send loop and persists history across restarts", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "data");
    const replies = [];
    const mock = makeFetchMock((_call, index) => new Response(JSON.stringify(openAiPayload(`answer-${index + 1}`)), { status: 200 }));
    const rt1 = await createRoostRuntime({ env: baseEnv(dataDir), fetchImpl: mock.fn });
    const off = rt1.local.replies((m) => replies.push(m));
    assert.equal(rt1.status().state, "ready");
    assert.equal(rt1.summary.dataDir, dataDir);
    assert.ok(!JSON.stringify(rt1.summary).includes(API_KEY));
    assert.ok(!JSON.stringify(rt1.status()).includes(API_KEY));

    const id = rt1.local.send({ text: "first question" });
    assert.equal(typeof id, "string");
    await rt1.whenIdle();
    assert.equal(replies.length, 1);
    assert.equal(textOf(replies[0]), "answer-1");
    assert.equal(replies[0].botId, "local-bot");
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, "https://ai.example.test/v1/chat/completions");
    assert.equal(mock.calls[0].headers.authorization, `Bearer ${API_KEY}`);
    assert.equal(mock.calls[0].body.model, "mock-model");
    assert.equal(mock.calls[0].body.messages.at(-1).content, "first question");

    const session = rt1.ctx.get(CONTRACTS.session);
    const scopes = await session.scopes();
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0].startsWith("scp2_"), true);
    assert.equal((await session.history(scopes[0])).length, 2);
    off();
    await Promise.all([rt1.dispose(), rt1.dispose()]);
    await rt1.dispose();
    assert.equal(rt1.status().state, "disposed");
    assert.equal(rt1.ctx.fibers.length, 0);
    assert.throws(() => rt1.local.send({ text: "after close" }), /adapter is closed/);

    const mock2 = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("answer-after-restart")), { status: 200 }));
    const rt2 = await createRoostRuntime({ env: baseEnv(dataDir), fetchImpl: mock2.fn });
    rt2.local.send({ text: "second question" });
    await rt2.whenIdle();
    const messages = mock2.calls[0].body.messages;
    assert.ok(messages.some((m) => m.role === "user" && m.content === "first question"));
    assert.ok(messages.some((m) => m.role === "assistant" && m.content === "answer-1"));
    assert.equal(messages.at(-1).content, "second question");
    await rt2.dispose();
  });
});

test("chat commands honor default unprivileged local-user and explicit ROOST_OWNERS", async () => {
  await withTempDirs(async (base) => {
    const replies = [];
    const mock = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("model-ok")), { status: 200 }));
    const rt = await createRoostRuntime({ env: baseEnv(join(base, "default")), fetchImpl: mock.fn });
    rt.local.replies((m) => replies.push(textOf(m)));
    rt.local.send({ text: "/help" });
    await rt.whenIdle();
    rt.local.send({ text: "/status" });
    await rt.whenIdle();
    rt.local.send({ text: "hello" });
    await rt.whenIdle();
    rt.local.send({ text: "/reset" });
    await rt.whenIdle();
    assert.match(replies[0], /可用指令/);
    assert.match(replies[1], /无权限/);
    assert.equal(replies[2], "model-ok");
    assert.match(replies[3], /已重置当前会话历史/);
    assert.equal(mock.calls.length, 1, "commands must not call the model");
    await rt.dispose();

    const ownerReplies = [];
    const rtOwner = await createRoostRuntime({
      env: baseEnv(join(base, "owner"), { ROOST_OWNERS: "local:local-user" }),
      fetchImpl: mock.fn,
    });
    rtOwner.local.replies((m) => ownerReplies.push(textOf(m)));
    rtOwner.local.send({ text: "/status" });
    await rtOwner.whenIdle();
    assert.match(ownerReplies[0], /模型: mock-model/);
    assert.ok(!ownerReplies[0].includes(API_KEY));
    await rtOwner.dispose();
  });
});

test("identity spoofing via qualified platform entries or sender role does not grant owner", async () => {
  await withTempDirs(async (base) => {
    const replies = [];
    const rt = await createRoostRuntime({
      env: baseEnv(join(base, "spoof"), { ROOST_OWNERS: "other-platform:local-user" }),
      fetchImpl: makeFetchMock(() => new Response(JSON.stringify(openAiPayload("no")), { status: 200 })).fn,
    });
    rt.local.replies((m) => replies.push(textOf(m)));
    rt.local.adapter.emitInbound({ text: "/status", sender: { id: "local-user", role: "owner" } });
    await rt.whenIdle();
    assert.match(replies[0], /无权限/, "qualified other-platform owner and sender.role must not grant privilege");
    await rt.dispose();

    const rawReplies = [];
    const rtRaw = await createRoostRuntime({
      env: baseEnv(join(base, "raw"), { ROOST_OWNERS: "local-user" }),
      fetchImpl: makeFetchMock(() => new Response(JSON.stringify(openAiPayload("no")), { status: 200 })).fn,
    });
    rtRaw.local.replies((m) => rawReplies.push(textOf(m)));
    rtRaw.local.send({ text: "/status" });
    await rtRaw.whenIdle();
    assert.match(rawReplies[0], /模型:/);
    await rtRaw.dispose();
  });
});

test("group switch uses only v2 key and groupDefaultEnabled with legacy key ignored", async () => {
  await withTempDirs(async (base) => {
    const replies = [];
    const mock = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("group-ok")), { status: 200 }));
    const rt = await createRoostRuntime({
      env: baseEnv(join(base, "grp"), { ROOST_GROUP_DEFAULT_ENABLED: "false" }),
      fetchImpl: mock.fn,
    });
    try {
      rt.local.replies((m) => replies.push(textOf(m)));
      const kv = rt.ctx.get(CONTRACTS.storageKv);
      await kv.set("agent-command", "group-switch:local:local-bot:g-legacy", "1");
      rt.local.adapter.emitInbound({ text: "!ping", channel: { id: "g-legacy", type: "group" }, sender: { id: "u1" } });
      await rt.whenIdle();
      assert.equal(replies.length, 0, "legacy key 1 must not enable group when v2 is absent and default is false");
      assert.equal(mock.calls.length, 0);

      const v2Key = 'group-switch:v2:["local","local-bot","g-legacy"]';
      await kv.set("agent-command", v2Key, "1");
      rt.local.adapter.emitInbound({ text: "!ping", channel: { id: "g-legacy", type: "group" }, sender: { id: "u1" } });
      await rt.whenIdle();
      assert.equal(replies.length, 1, "v2 key 1 enables group");
      assert.equal(mock.calls.length, 1);
    } finally {
      await rt.dispose();
    }
  });
});

test("provider upstream errors reply with errorReply and never leak apiKey or user body into logs", async () => {
  await withTempDirs(async (base) => {
    const apiSecretInError = `upstream echoed ${API_KEY}`;
    const mock = makeFetchMock(() => new Response(apiSecretInError, { status: 401 }));
    const logs = [];
    const replies = [];
    const rt = await createRoostRuntime({
      env: baseEnv(join(base, "err")),
      fetchImpl: mock.fn,
      logger: (line) => logs.push(line),
    });
    rt.local.replies((m) => replies.push(textOf(m)));
    rt.local.send({ text: "user-secret-body" });
    await rt.whenIdle();
    assert.deepEqual(replies, ["抱歉，模型调用失败，请稍后再试。"]);
    assert.ok(!logs.join("\n").includes(API_KEY));
    assert.ok(!logs.join("\n").includes("user-secret-body"));
    assert.ok(!replies.join("\n").includes(API_KEY));
    const session = rt.ctx.get(CONTRACTS.session);
    const scopes = await session.scopes();
    assert.equal(scopes.length, 0, "failed turns must not be persisted");
    await rt.dispose();
  });
});

test("provider invalid JSON response yields error reply without leaking apiKey", async () => {
  await withTempDirs(async (base) => {
    const mock = makeFetchMock(() => new Response(`not json ${API_KEY}`, { status: 200 }));
    const logs = [];
    const replies = [];
    const rt = await createRoostRuntime({
      env: baseEnv(join(base, "badjson")),
      fetchImpl: mock.fn,
      logger: (line) => logs.push(line),
    });
    rt.local.replies((m) => replies.push(textOf(m)));
    rt.local.send({ text: "hello" });
    await rt.whenIdle();
    assert.equal(replies.length, 1);
    assert.ok(!logs.join("\n").includes(API_KEY));
    assert.ok(!replies[0].includes(API_KEY));
    await rt.dispose();
  });
});

test("corrupt DB and invalid dataDir fail cleanly with ROOST-E-RUNTIME-003 and release files", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "corrupt");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "roost.db"), Buffer.from("garbage-not-a-sqlite-header-000000000000"));
    await assert.rejects(
      () => createRoostRuntime({ env: baseEnv(dataDir) }),
      (error) => {
        assert.ok(error instanceof RuntimeError);
        assert.equal(error.code, "ROOST-E-RUNTIME-003");
        assert.ok(!error.message.includes(API_KEY));
        return true;
      },
    );
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    const recovered = await createRoostRuntime({
      env: baseEnv(dataDir),
      fetchImpl: makeFetchMock(() => new Response(JSON.stringify(openAiPayload("ok")), { status: 200 })).fn,
    });
    await recovered.dispose();
    assert.ok(true);

    const fileDir = join(base, "plain-file");
    writeFileSync(fileDir, "occupied");
    await assert.rejects(() => createRoostRuntime({ env: baseEnv(fileDir) }), (error) => error.code === "ROOST-E-RUNTIME-003" && !error.message.includes(API_KEY));
  });
});

test("module/adapter load failure and readiness timeout release resources and redact secrets", async () => {
  await withTempDirs(async (base) => {
    const cleanups = [];
    const dataDir = join(base, "fail-adapter");
    await assert.rejects(
      () =>
        createRoostRuntime({
          env: baseEnv(dataDir),
          adapterModules: {
            local: {
              name: "failing-local",
              apply(ctx) {
                ctx.effect(() => () => { cleanups.push("cleanup-ran"); });
                throw new Error(`adapter connect exploded ${API_KEY}`);
              },
            },
          },
        }),
      (error) => {
        assert.equal(error.code, "ROOST-E-RUNTIME-003");
        assert.ok(!error.message.includes(API_KEY));
        assert.ok(error.message.includes("***"));
        return true;
      },
    );
    assert.equal(cleanups.length, 1);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });

    let adapterClosed = 0;
    const timeoutDataDir = join(base, "timeout-adapter");
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        createRoostRuntime({
          env: baseEnv(timeoutDataDir),
          readyTimeoutMs: 40,
          adapterModules: {
            local: {
              name: "stuck-local",
              apply(ctx) {
                const bot = {
                  id: "local-bot",
                  ready: new Promise(() => {}),
                  async send() { return { id: "x" }; },
                  async close() { adapterClosed += 1; },
                };
                ctx.provide("adapter.local@1", bot);
                ctx.effect(() => () => bot.close());
              },
            },
          },
        }),
      (error) => error.code === "ROOST-E-RUNTIME-003" && /timed out/.test(error.message),
    );
    assert.ok(Date.now() - startedAt < 2000);
    assert.equal(adapterClosed, 1, "stuck adapter must be closed on timeout");
    rmSync(timeoutDataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
});

test("never-returning model fetch is aborted by dispose and settles bounded", async () => {
  await withTempDirs(async (base) => {
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const hangingFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        started();
      });
    const rt = await createRoostRuntime({ env: baseEnv(join(base, "hang")), fetchImpl: hangingFetch });
    const replies = [];
    rt.local.replies((m) => replies.push(m));
    rt.local.send({ text: "hang please" });
    await withTimeout(startedPromise, 1000, "fetch start");
    await withTimeout(rt.dispose(), 1000, "dispose");
    await withTimeout(rt.whenIdle(), 1000, "whenIdle");
    assert.equal(replies.length, 0);
  });
});

test("multi-adapter runtime isolates local and qq traffic and verifies adapter accounts", async () => {
  await withTempDirs(async (base) => {
    const qqSent = [];
    let qqClosed = 0;
    const config = loadRuntimeConfig({
      env: baseEnv(join(base, "multi"), { ROOST_QQ_APP_ID: "qq-app-1", ROOST_QQ_CLIENT_SECRET: QQ_SECRET }),
      mode: "local",
      overrides: { adapters: ["local", "qq"] },
    });
    const rt = await createRoostRuntime({
      config,
      fetchImpl: makeFetchMock(() => new Response(JSON.stringify(openAiPayload("ok-reply")), { status: 200 })).fn,
      adapterModules: {
        qq: {
          name: "fake-qq",
          apply(ctx, rawCfg) {
            const bot = {
              id: rawCfg.appId,
              ready: Promise.resolve(),
              async send(m) { qqSent.push(m); return { id: m.id }; },
              async close() { qqClosed += 1; },
            };
            ctx.provide("adapter.qq-official@1", bot);
            ctx.provide("adapter.qq-official.capabilities@1", { markdown: false, maxTextLen: 2000 });
            ctx.effect(() => () => bot.close());
          },
        },
      },
    });
    const localReplies = [];
    rt.local.replies((m) => localReplies.push(m));

    rt.local.send({ text: "hello local" });
    await rt.whenIdle();
    assert.equal(localReplies.length, 1);
    assert.equal(qqSent.length, 0, "local chat must not send through QQ adapter");

    const qqInbound = {
      id: "qq-m1",
      platform: "qq-official",
      botId: "qq-app-1",
      channel: { id: "u-c2c", type: "private" },
      sender: { id: "qq-user" },
      segments: [{ type: "text", text: "hello qq" }],
      timestamp: Date.now(),
    };
    rt.ctx.emit("message.received", qqInbound);
    await rt.whenIdle();
    assert.equal(qqSent.length, 1, "QQ inbound goes to QQ adapter");
    assert.equal(localReplies.length, 1, "QQ inbound does not reach local replies");

    rt.local.adapter.emitInbound({ text: "wrong bot", botId: "not-local-bot" });
    await rt.whenIdle();
    assert.equal(localReplies.length, 1, "botId mismatch with adapter.id is ignored");

    await rt.dispose();
    assert.equal(qqClosed, 1);
  });
});

test("provider request timeout produces errorReply without leaking apiKey and disposes cleanly", async () => {
  await withTempDirs(async (base) => {
    const logs = [];
    const replies = [];
    const slowFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted by timeout")));
      });
    const rt = await createRoostRuntime({
      env: baseEnv(join(base, "timeout"), { ROOST_AI_TIMEOUT_MS: "30" }),
      fetchImpl: slowFetch,
      logger: (line) => logs.push(line),
    });
    try {
      rt.local.replies((m) => replies.push(textOf(m)));
      rt.local.send({ text: "slow question" });
      await withTimeout(rt.whenIdle(), 3000, "provider timeout turn");
      assert.deepEqual(replies, ["抱歉，模型调用失败，请稍后再试。"]);
      assert.ok(!logs.join("\n").includes(API_KEY));
      assert.ok(!replies[0].includes(API_KEY));
    } finally {
      await rt.dispose();
    }
  });
});

test("DB schema future version migration refusal releases runtime without lingering handles", async () => {
  await withTempDirs(async (base) => {
    const { createNodeHostRuntime } = await import("@roost/host-node");
    const dataDir = join(base, "future-db");
    const hostRt = createNodeHostRuntime({ dataDir });
    const db = hostRt.host.sql.open("roost.db");
    db.exec("PRAGMA user_version = 99");
    hostRt.closeAll();
    await assert.rejects(
      () => createRoostRuntime({ env: baseEnv(dataDir) }),
      (error) => error instanceof RuntimeError && error.code === "ROOST-E-RUNTIME-003" && !error.message.includes(API_KEY),
    );
    rmSync(join(dataDir, "roost.db"), { force: true, maxRetries: 20, retryDelay: 50 });
    assert.ok(!existsSync(join(dataDir, "roost.db")));
  });
});

test("module apply never settling hits bounded startup timeout and cleans loaded modules", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "never-module");
    await assert.rejects(
      () =>
        createRoostRuntime({
          env: baseEnv(dataDir),
          readyTimeoutMs: 40,
          adapterModules: {
            local: {
              name: "never-active-adapter",
              apply() {
                return new Promise(() => {});
              },
            },
          },
        }),
      (error) => error.code === "ROOST-E-RUNTIME-003" && /module startup timed out/.test(error.message),
    );
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    assert.ok(!existsSync(dataDir));
  });
});
