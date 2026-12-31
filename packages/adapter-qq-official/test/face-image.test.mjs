// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createQQOfficialSpec } from "../src/index.ts";

const APP_ID = "app-face";
const SECRET = "secret-face-xyz";
const TOKEN = "tok-face-123456";

function makePng(width = 128, height = 128) {
  const bytes = new Uint8Array(36);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  bytes.set([(width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff], 16);
  bytes.set([(height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff], 20);
  bytes.set([0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 24);
  return bytes;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function createMemoryFs() {
  const files = new Map();
  return {
    files,
    async readFile(path) {
      const entry = files.get(path);
      return entry ? new Uint8Array(entry.bytes) : undefined;
    },
    async writeFileAtomic(path, data) {
      files.set(path, { bytes: new Uint8Array(data), mtimeMs: 1_000_000 });
    },
    async mkdirp() {},
    async remove(path) {
      files.delete(path);
    },
    async list(dir) {
      const prefix = `${dir}/`;
      const out = [];
      for (const [path, entry] of files) {
        if (!path.startsWith(prefix)) continue;
        out.push({ name: path.slice(prefix.length), size: entry.bytes.length, mtimeMs: entry.mtimeMs });
      }
      return out;
    },
  };
}

function parseInitBody(init) {
  if (!init) return undefined;
  if (typeof init.body !== "string") return undefined;
  return JSON.parse(init.body);
}

function qfaceResponse(behavior, target) {
  if (behavior) return behavior(target);
  return new Response(makePng(), { status: 200, headers: { "content-type": "image/png" } });
}

function filesResponse(behavior, target, body) {
  if (behavior) return behavior(target, body);
  return jsonResponse({ file_uuid: "fu-1", file_info: "FILE-INFO-FACE", ttl: 3600 });
}

function createFetchRouter({ calls, qfaceBehavior, uploadBehavior }) {
  const messageCounter = { value: 0 };
  const routes = [
    { match: (target) => target.endsWith("/getAppAccessToken"), handle: () => jsonResponse({ access_token: TOKEN, expires_in: 7200 }) },
    { match: (target) => target.endsWith("/gateway"), handle: () => jsonResponse({ url: "wss://gateway.test/ws" }) },
    { match: (target) => target.startsWith("https://koishi.js.org/QFace/"), handle: (target) => qfaceResponse(qfaceBehavior, target) },
    { match: (target) => target.includes("/files"), handle: (target, body) => filesResponse(uploadBehavior, target, body) },
    {
      match: (target) => target.includes("/messages"),
      handle: () => {
        messageCounter.value += 1;
        return jsonResponse({ id: `sent-${messageCounter.value}` });
      },
    },
  ];
  return async (url, init) => {
    const target = String(url);
    const body = parseInitBody(init);
    calls.push({ url: target, method: init?.method, body, init });
    const route = routes.find((item) => item.match(target));
    if (route) return route.handle(target, body);
    return jsonResponse({ message: "not found" }, 404);
  };
}

function createHarness({ faceImages, uploadBehavior, qfaceBehavior, faceImageService } = {}) {
  const calls = [];
  const fetchImpl = createFetchRouter({ calls, qfaceBehavior, uploadBehavior });
  const sockets = [];
  const socketFactory = (url) => {
    const listeners = { open: [], message: [], close: [], error: [] };
    const socket = {
      url,
      closed: false,
      send() {},
      close() {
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
  const logs = [];
  const runtime = {
    log: (...args) => logs.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" ")),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) },
    emitMessage() {},
  };
  const fs = createMemoryFs();
  const connect = async (extra = {}) => {
    const bot = await createQQOfficialSpec().connect(
      {
        appId: APP_ID,
        clientSecret: SECRET,
        fetchImpl,
        socketFactory,
        now: () => 1_000_000,
        mediaFs: fs,
        dataDir: "data",
        ...(faceImages === undefined ? {} : { faceImages }),
        ...(faceImageService === undefined ? {} : { faceImageService }),
        ...extra,
      },
      runtime,
    );
    return bot;
  };
  return { calls, sockets, logs, fs, connect };
}

function groupMessage(segments) {
  return {
    id: "out-1",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: "group-1", type: "group" },
    sender: { id: APP_ID },
    segments,
    timestamp: 1,
  };
}

function emitGroupInbound(harness, id = "in-1") {
  harness.sockets[0].emitMessage({
    op: 0,
    s: 1,
    t: "GROUP_AT_MESSAGE_CREATE",
    d: { id, content: "ping", timestamp: 1_000_000, group_openid: "group-1", author: { member_openid: "u1" } },
  });
}

test("adapter sends face markup as msg_type 7 media after uploading the image and reuses cached file_info", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-1");
  const result = await bot.send(
    groupMessage([
      { type: "text", text: "hi " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    ]),
  );
  assert.deepEqual(result, { id: "sent-1" });
  const fileCall = harness.calls.find((call) => call.url.endsWith("/files"));
  assert.equal(fileCall.url, "https://api.sgroup.qq.com/v2/groups/group-1/files");
  assert.equal(fileCall.body.file_type, 1);
  assert.equal(fileCall.body.file_name, "187.png");
  assert.equal(fileCall.body.srv_send_msg, false);
  assert.equal(fileCall.body.file_data, Buffer.from(makePng()).toString("base64"));
  const messages = harness.calls.filter((call) => call.url.includes("/messages"));
  assert.deepEqual(messages.map((call) => call.body), [
    { content: "hi ", msg_type: 0, msg_id: "in-1", msg_seq: 1 },
    { content: " ", msg_type: 7, media: { file_info: "FILE-INFO-FACE" }, msg_id: "in-1", msg_seq: 2 },
  ]);
  // Second send reuses the uploaded file_info and cached image bytes.
  await bot.send(groupMessage([{ type: "text", text: "again " }, { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" }]));
  assert.equal(harness.calls.filter((call) => call.url.endsWith("/files")).length, 1);
  assert.equal(harness.calls.filter((call) => call.url.startsWith("https://koishi.js.org/QFace/")).length, 1);
  const messages2 = harness.calls.filter((call) => call.url.includes("/messages"));
  assert.equal(messages2.length, 4);
  assert.equal(messages2[3].body.msg_type, 7);
  assert.equal(messages2[3].body.msg_seq, 4);
  await bot.close();
});

test("faceImages off strips face marks and never calls QFace or /files", async () => {
  const harness = createHarness({ faceImages: "off" });
  const bot = await harness.connect();
  emitGroupInbound(harness, "in-off");
  await bot.send(
    groupMessage([
      { type: "text", text: "a " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " b" },
    ]),
  );
  assert.equal(harness.calls.some((call) => call.url.includes("/files")), false);
  assert.equal(harness.calls.some((call) => call.url.startsWith("https://koishi.js.org")), false);
  const messages = harness.calls.filter((call) => call.url.includes("/messages"));
  assert.deepEqual(messages.map((call) => call.body), [{ content: "a  b", msg_type: 0, msg_id: "in-off", msg_seq: 1 }]);
  await bot.close();
});

test("adapter downloads a QFace image via fetchImpl, caches it and sends media payload", async () => {
  const harness = createHarness();
  const bot = await harness.connect();
  const png = makePng();
  const result = await bot.send({
    id: "out-2",
    platform: "qq-official",
    botId: APP_ID,
    channel: { id: "user-1", type: "private" },
    sender: { id: APP_ID },
    segments: [{ type: "text", text: "【表情: 微笑】" }],
    timestamp: 1,
  });
  assert.deepEqual(result, { id: "sent-1" });
  assert.equal(harness.calls.some((call) => call.url === "https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png"), true);
  assert.equal(harness.fs.files.has("data/qq-face-images/14.png"), true);
  const messages = harness.calls.filter((call) => call.url.includes("/messages"));
  assert.equal(messages[0].url, "https://api.sgroup.qq.com/v2/users/user-1/messages");
  assert.deepEqual(messages[0].body, { content: " ", msg_type: 7, media: { file_info: "FILE-INFO-FACE" } });
  const fileCall = harness.calls.find((call) => call.url.includes("/files"));
  assert.equal(fileCall.url, "https://api.sgroup.qq.com/v2/users/user-1/files");
  assert.equal(fileCall.body.file_data, Buffer.from(png).toString("base64"));
  await bot.close();
});

test("adapter degrades to stripped text when image download or upload fails and logs stay redacted", async () => {
  const harness = createHarness({
    qfaceBehavior: () => new Response("<html>blocked</html>", { status: 200, headers: { "content-type": "text/html" } }),
  });
  const bot = await harness.connect();
  await bot.send(
    groupMessage([
      { type: "text", text: "before " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " after" },
    ]),
  );
  let messages = harness.calls.filter((call) => call.url.includes("/messages"));
  assert.deepEqual(messages.map((call) => call.body), [{ content: "before  after", msg_type: 0 }]);
  await bot.close();

  const uploadHarness = createHarness({
    uploadBehavior: () => new Response(`upload failed tok-face-123456 ${"A".repeat(120)}`, { status: 500 }),
  });
  const bot2 = await uploadHarness.connect();
  await bot2.send(
    groupMessage([
      { type: "text", text: "text " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    ]),
  );
  messages = uploadHarness.calls.filter((call) => call.url.includes("/messages"));
  assert.deepEqual(messages.map((call) => call.body), [{ content: "text ", msg_type: 0 }]);
  const logs = uploadHarness.logs.join("\n");
  assert.equal(logs.includes(TOKEN), false);
  assert.equal(logs.includes(SECRET), false);
  assert.equal(logs.includes("A".repeat(120)), false);
  await bot2.close();
});

test("adapter close disposes the injected face image service exactly once", async () => {
  let disposed = 0;
  const faceImageService = {
    mode: "auto",
    async resolve() {
      return { ok: false, reason: "disabled" };
    },
    dispose() {
      disposed += 1;
    },
  };
  const harness = createHarness({ faceImageService });
  const bot = await harness.connect();
  await bot.close();
  await bot.close();
  assert.equal(disposed, 1);
});

test("adapter upload failure degrades to stripped text without throwing or leaking file_data", async () => {
  const harness = createHarness({
    uploadBehavior: () => jsonResponse({ message: "bad upload", code: 304082 }, 400),
  });
  const bot = await harness.connect();
  const result = await bot.send(
    groupMessage([
      { type: "text", text: "hi" },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    ]),
  );
  assert.equal(result.id, "sent-1");
  const messages = harness.calls.filter((call) => call.url.includes("/messages"));
  assert.deepEqual(messages.map((call) => call.body), [{ content: "hi", msg_type: 0 }]);
  const serialized = JSON.stringify(harness.calls.filter((call) => call.url.includes("/messages")));
  assert.equal(serialized.includes("file_data"), false);
  assert.equal(serialized.includes("FILE-INFO"), false);
  assert.equal(harness.logs.join("\n").includes(TOKEN), false);
  await bot.close();
});
