// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  QQMediaError,
  QQMediaUploader,
  buildQQPartPayload,
  createQQOutboundSender,
  planQQOutboundFromText,
  planQQOutboundParts,
  toQQPayload,
} from "../src/index.ts";
import { chatMessage, makeJpeg, makePng } from "./helpers.mjs";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function createUploader({ handler, now = () => 1_000_000, ...options } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
    if (handler) return handler(url, init, calls.length);
    return jsonResponse({ file_uuid: "uuid-1", file_info: "FILE-INFO-1", ttl: 3600 });
  };
  const uploader = new QQMediaUploader({ token: () => "tok-secret-123456", fetchImpl, now, ...options });
  return { uploader, calls };
}

test("uploadImage posts base64 file_data with file_name and caches file_info per target", async () => {
  const { uploader, calls } = createUploader();
  const png = makePng();
  const first = await uploader.uploadImage({ scene: "group", target: "g1", bytes: png, fileName: "14.png", mime: "image/png" });
  assert.equal(first.file_info, "FILE-INFO-1");
  assert.equal(first.file_uuid, "uuid-1");
  assert.equal(first.ttl, 3600);
  assert.equal(first.cached, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.sgroup.qq.com/v2/groups/g1/files");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, {
    file_type: 1,
    file_data: Buffer.from(png).toString("base64"),
    file_name: "14.png",
    srv_send_msg: false,
  });
  const second = await uploader.uploadImage({ scene: "group", target: "g1", bytes: png, mime: "image/png" });
  assert.equal(second.cached, true);
  assert.equal(second.file_info, "FILE-INFO-1");
  assert.equal(calls.length, 1);
  assert.equal(uploader.size, 1);
  // A different target or scene is a separate cache key.
  await uploader.uploadImage({ scene: "group", target: "g2", bytes: png });
  await uploader.uploadImage({ scene: "c2c", target: "g1", bytes: png });
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, "https://api.sgroup.qq.com/v2/groups/g2/files");
  assert.equal(calls[2].url, "https://api.sgroup.qq.com/v2/users/g1/files");
});

test("upload cache honours server ttl with safety skew and re-uploads after expiry", async () => {
  let clock = 2_000_000;
  const { uploader, calls } = createUploader({
    now: () => clock,
    handler: () => jsonResponse({ file_info: "FI-TTL", ttl: 120 }),
  });
  await uploader.uploadImage({ scene: "c2c", target: "u1", bytes: makePng() });
  assert.equal(calls.length, 1);
  // ttl 120s - skew 60s = 60s cache lifetime.
  clock += 59_000;
  const hit = await uploader.uploadImage({ scene: "c2c", target: "u1", bytes: makePng() });
  assert.equal(hit.cached, true);
  clock += 2_000;
  const refreshed = await uploader.uploadImage({ scene: "c2c", target: "u1", bytes: makePng() });
  assert.equal(refreshed.cached, false);
  assert.equal(calls.length, 2);
});

test("upload cache is a bounded LRU and clear/dispose empty it", async () => {
  let counter = 0;
  const { uploader, calls } = createUploader({
    maxEntries: 2,
    handler: () => jsonResponse({ file_info: `FI-${(counter += 1)}`, ttl: 3600 }),
  });
  const png = makePng();
  await uploader.uploadImage({ scene: "group", target: "g", bytes: png, contentHash: "h1" });
  await uploader.uploadImage({ scene: "group", target: "g", bytes: png, contentHash: "h2" });
  const hit = await uploader.uploadImage({ scene: "group", target: "g", bytes: png, contentHash: "h1" });
  assert.equal(hit.cached, true);
  await uploader.uploadImage({ scene: "group", target: "g", bytes: png, contentHash: "h3" });
  assert.equal(uploader.size, 2);
  assert.equal(calls.length, 3);
  const evicted = await uploader.uploadImage({ scene: "group", target: "g", bytes: png, contentHash: "h2" });
  assert.equal(evicted.cached, false);
  assert.equal(calls.length, 4);
  uploader.clear();
  assert.equal(uploader.size, 0);
  uploader.dispose();
  await assert.rejects(() => uploader.uploadImage({ scene: "group", target: "g", bytes: png }), (error) => error instanceof QQMediaError && error.code === "disposed");
});

test("concurrent identical uploads are deduplicated to a single POST", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let count = 0;
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const { uploader } = createUploader({
    handler: async () => {
      count += 1;
      entered();
      await gate;
      return jsonResponse({ file_info: "FI-SHARED", ttl: 3600 });
    },
  });
  const png = makePng();
  const first = uploader.uploadImage({ scene: "group", target: "g", bytes: png });
  const second = uploader.uploadImage({ scene: "group", target: "g", bytes: png });
  await enteredPromise;
  assert.equal(count, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.file_info, "FI-SHARED");
  assert.equal(b.file_info, "FI-SHARED");
  assert.equal(count, 1);
});

test("upload failures are redacted, bounded and never retried", async () => {
  const longBase64 = "A".repeat(200);
  const { uploader, calls } = createUploader({
    handler: () => new Response(`error tok-secret-123456 file_data=${longBase64}`, { status: 500 }),
  });
  await assert.rejects(
    () => uploader.uploadImage({ scene: "group", target: "g", bytes: makePng() }),
    (error) => {
      assert.ok(error instanceof QQMediaError);
      assert.equal(error.code, "upload-failed");
      assert.equal(error.message.includes("tok-secret-123456"), false);
      assert.equal(error.message.includes(longBase64), false);
      assert.ok(error.message.length < 320);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  const rateLimited = createUploader({ handler: () => jsonResponse({ code: 22009, message: "msg limit exceed" }, 429) });
  await assert.rejects(
    () => rateLimited.uploader.uploadImage({ scene: "c2c", target: "u1", bytes: makePng() }),
    (error) => error instanceof QQMediaError && error.code === "upload-failed" && error.message.includes("HTTP 429"),
  );
  assert.equal(rateLimited.calls.length, 1);
});

test("malformed upload responses and invalid inputs are rejected before/after the network safely", async () => {
  const missing = createUploader({ handler: () => jsonResponse({ file_uuid: "u" }) });
  await assert.rejects(
    () => missing.uploader.uploadImage({ scene: "group", target: "g", bytes: makePng() }),
    (error) => error instanceof QQMediaError && error.code === "malformed-response" && /no file_info/.test(error.message),
  );
  const badTtl = createUploader({ handler: () => jsonResponse({ file_info: "FI", ttl: -5 }) });
  await assert.rejects(() => badTtl.uploader.uploadImage({ scene: "group", target: "g", bytes: makePng() }), /invalid ttl/);
  const nonObject = createUploader({ handler: () => jsonResponse("not-an-object") });
  await assert.rejects(() => nonObject.uploader.uploadImage({ scene: "group", target: "g", bytes: makePng() }), /not an object/);
  const empty = createUploader();
  await assert.rejects(() => empty.uploader.uploadImage({ scene: "group", target: "g", bytes: new Uint8Array() }), (error) => error instanceof QQMediaError && error.code === "invalid-image" && /empty/.test(error.message));
  await assert.rejects(() => empty.uploader.uploadImage({ scene: "group", target: "g", bytes: new TextEncoder().encode("<svg></svg>") }), (error) => error instanceof QQMediaError && error.code === "invalid-image" && /magic/.test(error.message));
  await assert.rejects(() => empty.uploader.uploadImage({ scene: "group", target: "g", bytes: makePng(4096, 64) }), (error) => error instanceof QQMediaError && error.code === "invalid-image" && /dimension/.test(error.message));
  await assert.rejects(() => empty.uploader.uploadImage({ scene: "other", target: "g", bytes: makePng() }), /invalid scene/);
  await assert.rejects(() => empty.uploader.uploadImage({ scene: "group", target: "", bytes: makePng() }), /missing target/);
  assert.equal(empty.calls.length, 0);
  const jpeg = await createUploader().uploader.uploadImage({ scene: "group", target: "g", bytes: makeJpeg(32, 32), mime: "image/jpeg", fileName: "bad name!!" });
  assert.equal(jpeg.file_info, "FILE-INFO-1");
});

test("upload uses an injected sha256 and supports content hash override", async () => {
  const hashes = [];
  const { uploader, calls } = createUploader({
    sha256: (bytes) => {
      hashes.push(bytes.length);
      return "injected-hash";
    },
  });
  await uploader.uploadImage({ scene: "group", target: "g", bytes: makePng() });
  await uploader.uploadImage({ scene: "group", target: "g", bytes: makeJpeg(16, 16), contentHash: "injected-hash" });
  assert.equal(calls.length, 1);
  assert.deepEqual(hashes, [makePng().length]);
});

test("planQQOutboundParts orders text and faces, merges adjacent text and enforces text budget", () => {
  const segments = [
    { kind: "text", text: "hello " },
    { kind: "face", name: "幽灵", faceId: 187 },
    { kind: "text", text: "world" },
  ];
  assert.deepEqual(planQQOutboundParts({ segments, maxParts: 5, maxTextLen: 2000 }), [
    { kind: "text", content: "hello " },
    { kind: "face", name: "幽灵", faceId: 187 },
    { kind: "text", content: "world" },
  ]);
  const merged = planQQOutboundParts({
    segments: [
      { kind: "text", text: "a" },
      { kind: "text", text: "b" },
      { kind: "face", name: "微笑", faceId: 14 },
      { kind: "text", text: "   " },
    ],
    maxParts: 5,
    maxTextLen: 10,
  });
  assert.deepEqual(merged, [
    { kind: "text", content: "ab" },
    { kind: "face", name: "微笑", faceId: 14 },
  ]);
  const budget = planQQOutboundParts({
    segments: [
      { kind: "text", text: "abcdef" },
      { kind: "face", name: "微笑", faceId: 14 },
      { kind: "text", text: "gh" },
    ],
    maxParts: 5,
    maxTextLen: 4,
  });
  assert.deepEqual(budget, [
    { kind: "text", content: "abcd" },
    { kind: "face", name: "微笑", faceId: 14 },
  ]);
  assert.deepEqual(planQQOutboundParts({ segments, maxParts: 0 }), []);
});

test("planQQOutboundParts caps face parts while always keeping body text", () => {
  const faces = Array.from({ length: 20 }, () => ({ kind: "face", name: "幽灵", faceId: 187 }));
  const pure = planQQOutboundParts({ segments: faces, maxParts: 5 });
  assert.equal(pure.length, 5);
  assert.equal(pure.every((part) => part.kind === "face"), true);
  const mixed = planQQOutboundParts({
    segments: [{ kind: "text", text: "hi " }, ...faces, { kind: "text", text: "bye" }],
    maxParts: 5,
  });
  assert.equal(mixed.length, 5);
  assert.deepEqual(mixed[0], { kind: "text", content: "hi " });
  assert.deepEqual(mixed[4], { kind: "text", content: "bye" });
  assert.equal(mixed.filter((part) => part.kind === "face").length, 3);
  const textOnly = planQQOutboundParts({
    segments: [
      { kind: "text", text: "a" },
      { kind: "face", name: "幽灵", faceId: 187 },
      { kind: "text", text: "b" },
      { kind: "face", name: "幽灵", faceId: 187 },
      { kind: "text", text: "c" },
    ],
    maxParts: 3,
  });
  assert.deepEqual(textOnly, [
    { kind: "text", content: "a" },
    { kind: "text", content: "b" },
    { kind: "text", content: "c" },
  ]);
});

test("buildQQPartPayload builds text and media payloads with passive reply fields", () => {
  assert.deepEqual(buildQQPartPayload({ part: { kind: "text", content: "hi" }, msgId: "in-1", msgSeq: 2 }), {
    content: "hi",
    msg_type: 0,
    msg_id: "in-1",
    msg_seq: 2,
  });
  assert.deepEqual(buildQQPartPayload({ part: { kind: "face", name: "幽灵", faceId: 187 }, fileInfo: "FI-1", msgId: "in-1", msgSeq: 3 }), {
    content: " ",
    msg_type: 7,
    media: { file_info: "FI-1" },
    msg_id: "in-1",
    msg_seq: 3,
  });
  assert.throws(() => buildQQPartPayload({ part: { kind: "face", name: "幽灵", faceId: 187 } }), /file_info/);
  assert.deepEqual(planQQOutboundFromText({ text: "a【表情: 幽灵】b", maxParts: 5, maxTextLen: 10 }), [
    { kind: "text", content: "a" },
    { kind: "face", name: "幽灵", faceId: 187 },
    { kind: "text", content: "b" },
  ]);
});

test("toQQPayload strips marks and control characters without emitting 0x14", () => {
  const message = chatMessage({ channelType: "private", segments: [{ type: "text", text: "a【表情: 幽灵】b[表情包]c[face:1]\u0014" }] });
  const payload = toQQPayload(message);
  assert.equal(payload.content, "abc");
  assert.equal(payload.content.includes("\u0014"), false);
  const marked = toQQPayload(chatMessage({ channelType: "private", segments: [{ type: "text", text: "a【表情: 幽灵】b" }] }), { markdownSafe: true });
  assert.equal(marked.content, "ab");
});

function createFakeTracker({ available = 5 } = {}) {
  let remaining = available;
  let nextSeq = 1;
  const state = { commits: 0, releases: 0, autoReserved: 0, explicitReserved: 0, lastAutoMsgId: "in-1" };
  return {
    state,
    setAvailable(value) {
      remaining = value;
    },
    availableAutoReplies() {
      return remaining;
    },
    availableReplies() {
      return remaining;
    },
    reserveAutoReply() {
      if (remaining <= 0) return undefined;
      remaining -= 1;
      state.autoReserved += 1;
      const msgSeq = nextSeq++;
      let settled = false;
      return {
        msgId: "in-1",
        msgSeq,
        commit() {
          if (settled) return;
          settled = true;
          state.commits += 1;
        },
        release() {
          if (settled) return;
          settled = true;
          state.releases += 1;
          remaining += 1;
        },
      };
    },
    availableReplies() {
      return remaining;
    },
    reserveExplicitReply(input) {
      if (remaining <= 0) return undefined;
      remaining -= 1;
      state.explicitReserved += 1;
      const msgSeq = nextSeq++;
      let settled = false;
      return {
        msgId: input.msgId,
        msgSeq,
        commit() {
          if (settled) return;
          settled = true;
          state.commits += 1;
        },
        release() {
          if (settled) return;
          settled = true;
          state.releases += 1;
          remaining += 1;
        },
      };
    },
  };
}

function createFakeApi({ fail } = {}) {
  const calls = [];
  const send = (kind) => async (target, payload) => {
    calls.push({ kind, target, payload });
    if (fail && fail(payload, calls.length)) throw new Error("QQ API send failed");
    return { id: `sent-${calls.length}` };
  };
  return { calls, sendGroupMessage: send("group"), sendPrivateMessage: send("private") };
}

function createSender({ api, tracker, resolve, upload, ...options } = {}) {
  const logs = [];
  const resolved = [];
  const uploaded = [];
  const sender = createQQOutboundSender({
    api,
    tracker,
    faceImages: {
      resolve: async (input) => {
        resolved.push(input);
        if (resolve) return resolve(input);
        return { ok: true, bytes: makePng(), mime: "image/png", source: "download" };
      },
    },
    uploader: {
      uploadImage: async (input) => {
        uploaded.push(input);
        if (upload) return upload(input);
        return { file_info: `FI-${input.target}`, cached: false };
      },
    },
    log: (...args) => logs.push(args.join(" ")),
    ...options,
  });
  return { sender, logs, resolved, uploaded };
}

test("sender delivers text + face image + text in order with passive msg_id/msg_seq", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ available: 5 });
  const { sender, resolved, uploaded } = createSender({ api, tracker });
  const result = await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "text", text: "hi " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " end" },
    ] }),
  );
  assert.deepEqual(result, { id: "sent-1" });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].faceId, 187);
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].scene, "group");
  assert.equal(uploaded[0].target, "group-a");
  assert.equal(uploaded[0].fileName, "187.png");
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { content: "hi ", msg_type: 0, msg_id: "in-1", msg_seq: 1 },
    { content: " ", msg_type: 7, media: { file_info: "FI-group-a" }, msg_id: "in-1", msg_seq: 2 },
    { content: " end", msg_type: 0, msg_id: "in-1", msg_seq: 3 },
  ]);
  assert.equal(tracker.state.commits, 3);
  assert.equal(tracker.state.releases, 0);
});

test("sender sends a pure-face private message as a single msg_type 7 payload", async () => {
  const api = createFakeApi();
  const { sender, uploaded } = createSender({ api, tracker: createFakeTracker() });
  const result = await sender.send(chatMessage({ channelType: "private", segments: [{ type: "text", text: "【表情: 微笑】" }] }));
  assert.equal(result.id, "sent-1");
  assert.equal(uploaded[0].scene, "c2c");
  assert.equal(uploaded[0].target, "user-1");
  assert.deepEqual(api.calls[0].payload, { content: " ", msg_type: 7, media: { file_info: "FI-user-1" } });
});

test("sender degrades unavailable or failing face images to stripped text without losing body text", async () => {
  const api = createFakeApi();
  const { sender, logs } = createSender({
    api,
    tracker: createFakeTracker(),
    resolve: async () => ({ ok: false, reason: "http-404" }),
  });
  await sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "before " }, { type: "text", text: "【表情: 幽灵】" }, { type: "text", text: " after" }] }));
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { content: "before  after", msg_type: 0, msg_id: "in-1", msg_seq: 1 },
  ]);
  const api2 = createFakeApi();
  const { sender: sender2, logs: logs2 } = createSender({
    api: api2,
    tracker: createFakeTracker(),
    upload: async () => {
      throw new Error("upload exploded tok-secret");
    },
  });
  await sender2.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "text【表情: 幽灵】" }] }));
  assert.deepEqual(api2.calls.map((call) => call.payload), [{ content: "text", msg_type: 0, msg_id: "in-1", msg_seq: 1 }]);
  assert.equal(logs2.some((line) => line.includes("face image degraded")), true);
  assert.equal(logs2.join("\n").includes("tok-secret"), false);
  assert.equal(logs.length, 0);
});

test("sender keeps going when an image send fails and releases only that reservation", async () => {
  const api = createFakeApi({ fail: (payload) => payload.msg_type === 7 });
  const tracker = createFakeTracker({ available: 5 });
  const { sender, logs } = createSender({ api, tracker });
  const result = await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "text", text: "before " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " after" },
    ] }),
  );
  assert.equal(result.id, "sent-1");
  assert.deepEqual(api.calls.map((call) => [call.payload.msg_type, call.payload.content, call.payload.msg_seq]), [
    [0, "before ", 1],
    [7, " ", 2],
    [0, " after", 3],
  ]);
  assert.equal(tracker.state.commits, 2);
  assert.equal(tracker.state.releases, 1);
  assert.equal(logs.some((line) => line.includes("face image send degraded")), true);
});

test("sender truncates text budget and drops empty trailing text when maxTextLen is hit", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, tracker: createFakeTracker(), maxTextLen: 4 });
  await sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "abcdef【表情: 幽灵】gh" }] }));
  assert.deepEqual(api.calls.map((call) => call.payload.msg_type), [0, 7]);
  assert.equal(api.calls[0].payload.content, "abcd");
});

test("sender caps parts to remaining passive quota and degrades extra faces (text preserved)", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ available: 2 });
  const { sender, resolved } = createSender({ api, tracker });
  await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "text", text: "hi" },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "face", kind: "system", name: "微笑", display: "【表情: 微笑】" },
    ] }),
  );
  assert.equal(resolved.length, 1);
  assert.deepEqual(api.calls.map((call) => [call.payload.msg_type, call.payload.msg_seq]), [
    [0, 1],
    [7, 2],
  ]);
  assert.equal(tracker.state.commits, 2);
});

test("sender falls back to a proactive single text when group passive quota is exhausted", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ available: 0 });
  const { sender, resolved } = createSender({ api, tracker });
  await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "text", text: "hi " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    ] }),
  );
  assert.equal(resolved.length, 0);
  assert.deepEqual(api.calls.map((call) => call.payload), [{ content: "hi ", msg_type: 0 }]);
  const pure = createSender({ api: createFakeApi(), tracker: createFakeTracker({ available: 0 }) }).sender;
  await assert.rejects(() => pure.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "【表情: 幽灵】" }] })), /empty content after face sanitization/);
});

test("sender rejects pure-face messages when every image is unavailable and sends nothing", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ available: 5 });
  const { sender } = createSender({
    api,
    tracker,
    resolve: async () => ({ ok: false, reason: "disabled" }),
  });
  await assert.rejects(
    () => sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "【表情: 幽灵】【表情: 微笑】" }] })),
    /empty content after face sanitization/,
  );
  assert.equal(api.calls.length, 0);
  assert.equal(tracker.state.releases, 0);
  assert.equal(tracker.state.commits, 0);
});

test("sender strips faces without images on markdownSafe channels or when images are disabled", async () => {
  for (const options of [{ markdownSafe: true }, { faceImagesEnabled: false }]) {
    const api = createFakeApi();
    const { sender, resolved, uploaded } = createSender({ api, tracker: createFakeTracker(), ...options });
    await sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "a【表情: 幽灵】b" }] }));
    assert.equal(resolved.length, 0);
    assert.equal(uploaded.length, 0);
    assert.deepEqual(api.calls.map((call) => call.payload), [{ content: "ab", msg_type: 0, msg_id: "in-1", msg_seq: 1 }]);
  }
});

test("sender treats explicit group replies as shared passive quota consumers", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ available: 5 });
  const { sender } = createSender({ api, tracker });
  await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "reply", messageId: "explicit-1" },
      { type: "text", text: "hi " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    ] }),
  );
  assert.equal(tracker.state.autoReserved, 0);
  assert.equal(tracker.state.explicitReserved, 2);
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { content: "hi ", msg_type: 0, msg_id: "explicit-1", msg_seq: 1 },
    { content: " ", msg_type: 7, media: { file_info: "FI-group-a" }, msg_id: "explicit-1", msg_seq: 2 },
  ]);
  // The same quota serves later automatic replies.
  await sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "auto" }] }));
  assert.deepEqual(api.calls.at(-1).payload, { content: "auto", msg_type: 0, msg_id: "in-1", msg_seq: 3 });
});

test("sender sends explicit parts beyond the granted slots proactively and logs the degradation", async () => {
  const api = createFakeApi();
  let granted = 0;
  const tracker = {
    availableReplies: () => 2,
    availableAutoReplies: () => 0,
    reserveAutoReply: () => undefined,
    reserveExplicitReply() {
      if (granted > 0) return undefined;
      granted += 1;
      return { msgId: "explicit-1", msgSeq: 1, commit() {}, release() {} };
    },
  };
  const { sender, logs } = createSender({ api, tracker });
  await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "reply", messageId: "explicit-1" },
      { type: "text", text: "body " },
      { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    ] }),
  );
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { content: "body ", msg_type: 0, msg_id: "explicit-1", msg_seq: 1 },
    { content: " ", msg_type: 7, media: { file_info: "FI-group-a" } },
  ]);
  assert.ok(logs.some((line) => line.includes("passive reply quota exhausted")));
});

test("sender degrades an explicit group reply to a proactive text when no slot is granted", async () => {
  const api = createFakeApi();
  const tracker = {
    availableReplies: () => 0,
    availableAutoReplies: () => 0,
    reserveAutoReply: () => undefined,
    reserveExplicitReply: () => undefined,
  };
  const { sender } = createSender({ api, tracker });
  await sender.send(
    chatMessage({ channelType: "group", segments: [
      { type: "reply", messageId: "explicit-1" },
      { type: "text", text: "hi" },
    ] }),
  );
  assert.deepEqual(api.calls.map((call) => call.payload), [{ content: "hi", msg_type: 0 }]);
  // Private explicit replies keep the legacy msg_id passthrough (no seq, no quota).
  const privateApi = createFakeApi();
  const { sender: privateSender } = createSender({ api: privateApi, tracker });
  await privateSender.send(
    chatMessage({ channelType: "private", segments: [
      { type: "reply", messageId: "explicit-2" },
      { type: "text", text: "dm" },
    ] }),
  );
  assert.deepEqual(privateApi.calls.map((call) => call.payload), [{ content: "dm", msg_type: 0, msg_id: "explicit-2" }]);
});

test("sender fails the whole send when a text part fails and releases remaining reservations", async () => {
  const api = createFakeApi({ fail: (payload) => payload.msg_type === 0 });
  const tracker = createFakeTracker({ available: 5 });
  const { sender } = createSender({ api, tracker });
  await assert.rejects(
    () =>
      sender.send(
        chatMessage({ channelType: "group", segments: [
          { type: "text", text: "hi " },
          { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
          { type: "text", text: " tail" },
        ] }),
      ),
    /QQ API send failed/,
  );
  assert.equal(api.calls.length, 1);
  assert.equal(tracker.state.releases, 3);
  assert.equal(tracker.state.commits, 0);
});

test("sender handles 20 consecutive faces under the 5-message passive cap and rejects unknown channels", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ available: 5 });
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: `${"【表情: 幽灵】".repeat(20)}` }] }));
  assert.equal(api.calls.length, 5);
  assert.equal(api.calls.every((call) => call.payload.msg_type === 7), true);
  assert.deepEqual(api.calls.map((call) => call.payload.msg_seq), [1, 2, 3, 4, 5]);
  await assert.rejects(
    () => sender.send({ ...chatMessage({ channelType: "group", segments: [{ type: "text", text: "x" }] }), channel: { id: "c", type: "channel" } }),
    /unsupported channel type/,
  );
});

test("sender handles concurrent quota reservation race by falling back to one stripped text", async () => {
  const api = createFakeApi();
  let remaining = 1;
  let callsToReserve = 0;
  const tracker = {
    availableAutoReplies: () => remaining,
    reserveAutoReply() {
      callsToReserve += 1;
      // Simulate a concurrent consumer taking the last slot between plan and reserve.
      return undefined;
    },
    reserveExplicitReply(input) {
      return { msgId: input.msgId, msgSeq: 1, commit() {}, release() {} };
    },
  };
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ channelType: "group", segments: [{ type: "text", text: "hi " }, { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" }] }));
  assert.equal(callsToReserve, 1);
  assert.deepEqual(api.calls.map((call) => call.payload), [{ content: "hi ", msg_type: 0 }]);
});
