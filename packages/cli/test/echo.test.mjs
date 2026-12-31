// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createContext } from "@roost/kernel";
import { toQQPayload } from "@roost/adapter-qq-official";
import { buildEchoReply, createEchoModule, startEcho } from "../src/echo.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.ts");
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;

function makeMessage(overrides = {}) {
  return {
    id: "m1",
    platform: "qq-official",
    botId: "app",
    channel: { id: "g1", type: "group" },
    sender: { id: "u1" },
    segments: [{ type: "text", text: "hello" }],
    timestamp: 1,
    ...overrides,
  };
}

function runEchoCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, ["--import", loader, cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ROOST_QQ_APP_ID: "", ROOST_QQ_CLIENT_SECRET: "", ...envOverrides },
  });
}

test("buildEchoReply concatenates text and markdown segments into one text segment", () => {
  const message = makeMessage({
    segments: [
      { type: "text", text: "hi " },
      { type: "mention", userId: "u2" },
      { type: "markdown", text: "**roost**" },
      { type: "image", url: "https://example.invalid/a.png" },
    ],
  });
  const reply = buildEchoReply(message, "app");
  assert.match(reply.id, /^[0-9a-f-]{36}$/);
  assert.equal(reply.platform, "qq-official");
  assert.equal(reply.botId, "app");
  assert.deepEqual(reply.sender, { id: "bot", role: "owner" });
  assert.equal(reply.segments.length, 1);
  assert.deepEqual(reply.segments[0], { type: "text", text: "hi **roost**" });
  assert.equal(typeof reply.timestamp, "number");
});

test("buildEchoReply copies channel instead of sharing the source object", () => {
  const message = makeMessage();
  const reply = buildEchoReply(message, "app");
  assert.notEqual(reply.channel, message.channel);
  assert.deepEqual(reply.channel, message.channel);
  reply.channel.id = "changed";
  assert.equal(message.channel.id, "g1");
});

test("createEchoModule uses the injected clock and reports send failures through the logger", async () => {
  const logs = [];
  const sent = [];
  const ctx = createContext();
  ctx.provide("adapter.qq-official@1", {
    send: async (message) => {
      sent.push(message);
      throw new Error("send boom");
    },
  });
  ctx.plugin(createEchoModule({ appId: "app-x", now: () => 1234, logger: (line) => logs.push(line) }));
  ctx.emit("message.received", makeMessage({ botId: "app-x" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].botId, "app-x");
  assert.equal(sent[0].timestamp, 1234);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /send boom/);
  await ctx.dispose();
});

test("createEchoModule ignores messages when the adapter service is absent", async () => {
  const ctx = createContext();
  ctx.plugin(createEchoModule({ appId: "app" }));
  assert.doesNotThrow(() => ctx.emit("message.received", makeMessage()));
  await new Promise((resolve) => setImmediate(resolve));
  await ctx.dispose();
});

function createEchoHarness(appId = "app") {
  const sent = [];
  const ctx = createContext();
  ctx.provide("adapter.qq-official@1", {
    send: async (message) => {
      sent.push(message);
      return { id: "x" };
    },
  });
  ctx.plugin(createEchoModule({ appId }));
  return {
    ctx,
    sent,
    async flush() {
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("createEchoModule ignores inbound messages from other platforms", async () => {
  const harness = createEchoHarness();
  harness.ctx.emit("message.received", makeMessage({ platform: "sandbox", botId: "app" }));
  harness.ctx.emit("message.received", makeMessage({ platform: "telegram", botId: "app" }));
  await harness.flush();
  assert.equal(harness.sent.length, 0);
  await harness.ctx.dispose();
});

test("createEchoModule ignores same-platform messages from another bot account", async () => {
  const harness = createEchoHarness();
  harness.ctx.emit("message.received", makeMessage({ platform: "qq-official", botId: "other-app" }));
  await harness.flush();
  assert.equal(harness.sent.length, 0);
  await harness.ctx.dispose();
});

test("createEchoModule echoes matching platform and botId and ignores empty appId", async () => {
  const harness = createEchoHarness();
  harness.ctx.emit("message.received", makeMessage({ platform: "qq-official", botId: "app" }));
  await harness.flush();
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.sent[0].botId, "app");
  assert.equal(harness.sent[0].platform, "qq-official");
  await harness.ctx.dispose();

  const empty = createEchoHarness("");
  empty.ctx.emit("message.received", makeMessage({ platform: "qq-official", botId: "" }));
  await empty.flush();
  assert.equal(empty.sent.length, 0);
  await empty.ctx.dispose();
});

test("startEcho emits replies through the injected module and stops after dispose", async () => {
  let captured;
  let closed = false;
  const sent = [];
  const fakeModule = {
    name: "adapter-qq-official",
    apply(ctx) {
      captured = ctx;
      ctx.provide("adapter.qq-official@1", {
        id: "app",
        send: async (message) => {
          sent.push(message);
          return { id: "x" };
        },
        close: async () => {
          closed = true;
        },
      });
      return () => {
        closed = true;
      };
    },
  };
  const { dispose } = await startEcho({
    appId: "app",
    clientSecret: "dummy-secret",
    module: fakeModule,
    logger: () => {},
  });
  assert.ok(captured);
  captured.emit("message.received", makeMessage());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel.id, "g1");
  assert.equal(sent[0].segments[0].text, "hello");
  assert.equal(sent[0].botId, "app");

  await dispose();
  assert.equal(closed, true);
  captured.emit("message.received", makeMessage());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
});

test("roost echo --json reports ROOST-E-CLI-002 when env vars are missing", () => {
  const res = runEchoCli(["echo", "--json"]);
  assert.equal(res.status, 2);
  const lines = res.stderr.trim().split("\n");
  assert.equal(lines.length, 1);
  const out = JSON.parse(lines[0]);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "ROOST-E-CLI-002");
  assert.equal(out.error.message, "ROOST_QQ_APP_ID and ROOST_QQ_CLIENT_SECRET are required");
});

test("roost echo reports plain error when env vars are missing", () => {
  const res = runEchoCli(["echo"]);
  assert.equal(res.status, 2);
  assert.equal(res.stderr.trim(), "ROOST_QQ_APP_ID and ROOST_QQ_CLIENT_SECRET are required");
});

test("roost help lists the echo subcommand", () => {
  const res = spawnSync(process.execPath, ["--import", loader, cli, "help"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /echo\s+Start QQ official echo bot/);
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushImmediate() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("startEcho waits for async apply and adapter ready before reporting listening", async () => {
  const logs = [];
  const applyGate = createDeferred();
  let applyClosed = false;
  const applyPending = startEcho({
    appId: "app",
    clientSecret: "secret",
    module: {
      name: "delayed-adapter",
      apply(ctx) {
        ctx.provide("adapter.qq-official@1", {
          id: "app",
          send: async (message) => ({ id: "x" }),
          close: async () => { applyClosed = true; },
        });
        return applyGate.promise.then(() => () => { applyClosed = true; });
      },
    },
    logger: (line) => logs.push(line),
  });
  await flushImmediate();
  assert.deepEqual(logs, []);
  applyGate.resolve();
  const firstEcho = await applyPending;
  assert.deepEqual(logs, ["roost echo: listening as app"]);
  await firstEcho.dispose();
  assert.equal(applyClosed, true);

  logs.length = 0;
  const readyGate = createDeferred();
  let readyClosed = false;
  const readyModule = {
    name: "ready-adapter",
    apply(ctx) {
      ctx.provide("adapter.qq-official@1", {
        id: "app",
        send: async () => ({ id: "x" }),
        close: async () => { readyClosed = true; },
        ready: readyGate.promise,
      });
      return () => { readyClosed = true; };
    },
  };
  const readyPending = startEcho({ appId: "app", clientSecret: "secret", module: readyModule, logger: (line) => logs.push(line) });
  await flushImmediate();
  assert.deepEqual(logs, []);
  readyGate.resolve();
  const secondEcho = await readyPending;
  assert.deepEqual(logs, ["roost echo: listening as app"]);
  await secondEcho.dispose();
  assert.equal(readyClosed, true);
});

test("startEcho rejects with bounded errors and cleans up on adapter failure or timeout", async () => {
  const cases = [
    {
      name: "apply rejects",
      pattern: /roost echo: startup failed: connect boom/,
      timeoutMs: undefined,
      build: (onCleanup) => ({
        name: "failing-adapter",
        apply(ctx) {
          ctx.effect(() => () => onCleanup());
          return Promise.reject(new Error("connect boom"));
        },
      }),
    },
    {
      name: "apply never settles",
      pattern: /roost echo: adapter startup timed out after 10ms/,
      timeoutMs: 10,
      build: (onCleanup) => ({
        name: "stuck-adapter",
        apply(ctx) {
          ctx.effect(() => () => onCleanup());
          return new Promise(() => {});
        },
      }),
    },
    {
      name: "ready signal never resolves",
      pattern: /roost echo: gateway READY timed out after 10ms/,
      timeoutMs: 10,
      build: (onCleanup) => ({
        name: "unready-adapter",
        apply(ctx) {
          ctx.provide("adapter.qq-official@1", {
            id: "app",
            send: async () => ({ id: "x" }),
            close: async () => onCleanup(),
            ready: new Promise(() => {}),
          });
          return () => onCleanup();
        },
      }),
    },
  ];
  for (const item of cases) {
    const logs = [];
    let cleaned = false;
    const module = item.build(() => { cleaned = true; });
    await assert.rejects(
      () => startEcho({ appId: "app", clientSecret: "secret", module, logger: (line) => logs.push(line), readyTimeoutMs: item.timeoutMs }),
      item.pattern,
      item.name,
    );
    assert.equal(cleaned, true, item.name);
    assert.deepEqual(logs, [], item.name);
  }
});

test("startEcho refuses to report listening when the adapter provides no sendable bot service", async () => {
  const cases = [
    {
      name: "no service at all",
      pattern: /roost echo: adapter did not provide a sendable bot service \(adapter\.qq-official@1\)/,
      build: (onCleanup) => ({
        name: "serviceless-adapter",
        apply(ctx) {
          ctx.effect(() => () => onCleanup());
          return () => onCleanup();
        },
      }),
    },
    {
      name: "service without a send function",
      pattern: /roost echo: adapter did not provide a sendable bot service \(adapter\.qq-official@1\)/,
      build: (onCleanup) => ({
        name: "unsendable-adapter",
        apply(ctx) {
          ctx.provide("adapter.qq-official@1", { id: "app", close: async () => onCleanup() });
          return () => onCleanup();
        },
      }),
    },
  ];
  for (const item of cases) {
    const logs = [];
    let cleaned = false;
    const module = item.build(() => { cleaned = true; });
    await assert.rejects(
      () => startEcho({ appId: "app", clientSecret: "secret", module, logger: (line) => logs.push(line) }),
      item.pattern,
      item.name,
    );
    assert.equal(cleaned, true, `${item.name}: cleanup is bounded`);
    assert.deepEqual(logs, [], `${item.name}: no listening output`);
  }
});

test("startEcho still reports listening when the bot service provides send without a ready promise", async () => {
  const logs = [];
  let closed = false;
  const { dispose } = await startEcho({
    appId: "app",
    clientSecret: "secret",
    module: {
      name: "plain-adapter",
      apply(ctx) {
        ctx.provide("adapter.qq-official@1", {
          id: "app",
          send: async () => ({ id: "x" }),
          close: async () => { closed = true; },
        });
        return () => { closed = true; };
      },
    },
    logger: (line) => logs.push(line),
  });
  assert.deepEqual(logs, ["roost echo: listening as app"], "normal path output is unchanged");
  await dispose();
  assert.equal(closed, true);
});

const cliModuleUrl = new URL("../src/cli.ts", import.meta.url).href;

function runEchoScript(script) {
  return spawnSync(process.execPath, ["--import", loader, "--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, ROOST_QQ_APP_ID: "app", ROOST_QQ_CLIENT_SECRET: "secret" },
  });
}

test("runEcho reports ROOST-E-CLI-009 and no listening output when startup fails", () => {
  const failingStart = 'start: async () => { throw new Error("connect refused"); }';
  const json = runEchoScript(
    `const { runEcho } = await import(${JSON.stringify(cliModuleUrl)}); await runEcho(true, { ${failingStart} }); process.exit(process.exitCode ?? 0);`,
  );
  assert.equal(json.status, 1);
  assert.equal(json.stdout, "");
  assert.deepEqual(JSON.parse(json.stderr.trim()), {
    ok: false,
    error: { code: "ROOST-E-CLI-009", message: "connect refused" },
  });
  const plain = runEchoScript(
    `const { runEcho } = await import(${JSON.stringify(cliModuleUrl)}); await runEcho(false, { ${failingStart} }); process.exit(process.exitCode ?? 0);`,
  );
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, "");
  assert.equal(plain.stderr.trim(), "connect refused");
});

test("runEcho waits for startEcho and prints listening JSON only after readiness", () => {
  const script = `const { runEcho } = await import(${JSON.stringify(cliModuleUrl)});
let disposed = false;
const start = ({ logger }) => new Promise((resolve) => {
  setTimeout(() => {
    logger("roost echo: listening as app-ready");
    resolve({ dispose: async () => { disposed = true; } });
  }, 5);
});
await runEcho(true, { start, wait: false });
process.stdout.write(JSON.stringify({ disposed }) + "\\n");`;
  const res = runEchoScript(script);
  assert.equal(res.status, 0);
  const lines = res.stdout.trim().split("\n");
  assert.deepEqual(JSON.parse(lines[0]), { ok: true, event: "listening", appId: "app" });
  assert.deepEqual(JSON.parse(lines[1]), { disposed: true });
  assert.match(res.stderr, /roost echo: listening as app-ready/);
});

test("echo reply keeps canonical faces in text and toQQPayload strips them without 0x14 or raw markup", () => {
  const withSystemFace = makeMessage({
    segments: [
      { type: "text", text: "hi " },
      { type: "face", faceType: 1, faceId: "187", ext: "eyJ0ZXh0Ijoi5bm954G1In0=", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " ok" },
    ],
  });
  const reply = buildEchoReply(withSystemFace, "app");
  assert.equal(reply.segments[0].text, "hi 【表情: 幽灵】 ok");
  const payload = toQQPayload(reply);
  assert.equal(payload.content, "hi  ok");
  assert.equal(payload.content.includes("\u0014"), false);
  assert.equal(payload.content.includes("【表情"), false);
  assert.equal(payload.content.includes("[face:"), false);

  const withSticker = makeMessage({
    segments: [
      { type: "text", text: "hi " },
      { type: "face", faceType: 4, faceId: "", kind: "sticker", display: "[表情包]" },
      { type: "text", text: " ok" },
    ],
  });
  const stickerReply = buildEchoReply(withSticker, "app");
  assert.equal(stickerReply.segments[0].text, "hi [表情包] ok");
  const stickerPayload = toQQPayload(stickerReply);
  assert.equal(stickerPayload.content, "hi  ok");
  assert.equal(stickerPayload.content.includes("[表情包]"), false);

  const legacyFace = makeMessage({
    segments: [
      { type: "text", text: "hi " },
      { type: "face", faceType: 4 },
      { type: "text", text: " ok" },
    ],
  });
  const legacyReply = buildEchoReply(legacyFace, "app");
  assert.equal(legacyReply.segments[0].text.includes("[face:"), false);
  assert.equal(toQQPayload(legacyReply).content.includes("[face:"), false);

  const rawMarkerText = makeMessage({ segments: [{ type: "text", text: "raw <faceType=1,faceId=\"187\",ext=\"eyJ0ZXh0Ijoi5bm954G1In0=\"> text" }] });
  const sanitized = toQQPayload(buildEchoReply(rawMarkerText, "app"));
  assert.equal(sanitized.content.includes("<faceType="), false);
  assert.equal(sanitized.content.includes("\u0014"), false);
  assert.equal(sanitized.content, "raw  text");
});
