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

test("echo reply and QQ payload never forward raw face markup", () => {
  const withFaceSegment = makeMessage({
    segments: [
      { type: "text", text: "hi " },
      { type: "face", faceType: 4 },
      { type: "text", text: " ok" },
    ],
  });
  const reply = buildEchoReply(withFaceSegment, "app");
  const payload = toQQPayload(reply);
  assert.equal(payload.content.includes("<faceType="), false);
  assert.equal(payload.content, "hi  ok");

  const rawMarkerText = makeMessage({ segments: [{ type: "text", text: "raw <faceType=4,faceId=\"\"> text" }] });
  const sanitized = toQQPayload(buildEchoReply(rawMarkerText, "app"));
  assert.equal(sanitized.content.includes("<faceType="), false);
  assert.equal(sanitized.content, "raw [face:4] text");
});
