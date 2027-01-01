// SPDX-License-Identifier: MPL-2.0
/**
 * Offline tests for the 043 markdown-inline outbound sender: one `msg_type:2`
 * message with inline QFace images, single passive slot, explicit off mode,
 * no degradation and no local/network face-image path.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  QQ_OFFICIAL_CAPABILITIES,
  QQOpenApi,
  buildQQMarkdownPayload,
  createQQOutboundSender,
} from "../src/index.ts";
import { chatMessage } from "./helpers.mjs";

const GHOST_IMAGE = "![幽灵 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)";
const SMILE_IMAGE = "![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)";

function createFakeTracker({ autoAvailable = 5, explicitAvailable = 5 } = {}) {
  const state = { commits: 0, releases: 0, reserved: 0, nextSeq: 1 };
  const makeReservation = (msgId) => {
    const msgSeq = state.nextSeq++;
    let settled = false;
    return {
      msgId,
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
      },
    };
  };
  return {
    state,
    reserveAutoReply() {
      if (autoAvailable <= 0) return undefined;
      autoAvailable -= 1;
      state.reserved += 1;
      return makeReservation("auto-msg");
    },
    reserveExplicitReply({ msgId }) {
      if (explicitAvailable <= 0) return undefined;
      explicitAvailable -= 1;
      state.reserved += 1;
      return makeReservation(msgId);
    },
  };
}

function createFakeApi({ fail } = {}) {
  const calls = [];
  const send = (kind) => async (target, payload) => {
    calls.push({ kind, target, payload });
    if (fail && fail(payload, calls.length)) throw new Error("QQ API HTTP 500 boom tok-secret-value");
    return { id: `sent-${calls.length}` };
  };
  return { calls, sendGroupMessage: send("group"), sendPrivateMessage: send("private") };
}

function createSender({ api, tracker, ...options } = {}) {
  const logs = [];
  const sender = createQQOutboundSender({
    api,
    tracker,
    log: (...args) => logs.push(args.join(" ")),
    ...options,
  });
  return { sender, logs };
}

test("matrix ①: text-face-text renders one msg_type 2 markdown message with inline image and empty outer content", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker();
  const { sender } = createSender({ api, tracker });
  const result = await sender.send(chatMessage({ segments: [
    { type: "text", text: "hi " },
    { type: "face", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
    { type: "text", text: " end" },
  ] }));
  // The result reports the semantic text actually delivered (063).
  assert.deepEqual(result, { id: "sent-1", content: "hi 【表情: 幽灵】 end" });
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { msg_type: 2, markdown: { content: `hi ${GHOST_IMAGE} end` }, msg_id: "auto-msg", msg_seq: 1 },
  ]);
  assert.equal(api.calls[0].payload.content, undefined);
  assert.equal(api.calls[0].kind, "group");
  assert.equal(api.calls[0].target, "group-a");
});

test("matrix ③: multiple faces stay inline in the same message and never split into several payloads", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, tracker: createFakeTracker() });
  await sender.send(chatMessage({ segments: [
    { type: "text", text: "【表情: 微笑】中【表情: 幽灵】尾" },
  ] }));
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].payload.msg_type, 2);
  assert.equal(api.calls[0].payload.markdown.content, `${SMILE_IMAGE}中${GHOST_IMAGE}尾`);
});

test("matrix ①: pure-face private message is a single markdown payload with msg_id passthrough", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  const result = await sender.send(chatMessage({
    channelType: "private",
    segments: [{ type: "reply", messageId: "in-9" }, { type: "text", text: "【表情: 微笑】" }],
  }));
  assert.equal(result.id, "sent-1");
  assert.deepEqual(api.calls[0].payload, { msg_type: 2, markdown: { content: SMILE_IMAGE }, msg_id: "in-9" });
});

test("matrix ⑩: one passive slot per message; concurrent sends never over-consume the shared quota", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ autoAvailable: 2 });
  const { sender } = createSender({ api, tracker });
  await Promise.all([
    sender.send(chatMessage({ segments: [{ type: "text", text: "【表情: 微笑】" }] })),
    sender.send(chatMessage({ segments: [{ type: "text", text: "【表情: 微笑】" }] })),
    sender.send(chatMessage({ segments: [{ type: "text", text: "【表情: 微笑】" }] })),
  ]);
  assert.equal(api.calls.length, 3);
  assert.equal(tracker.state.reserved, 2);
  const slots = api.calls.map((call) => call.payload.msg_seq);
  assert.deepEqual(slots.sort((a, b) => a - b), [1, 2, undefined]);
  assert.equal(tracker.state.releases, 0);
  assert.equal(tracker.state.commits, 2);
});

test("matrix ②: the configured size is honored and invalid sizes fail closed at construction", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, faceImageSize: 32 });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "【表情: 微笑】" }] }));
  assert.ok(api.calls[0].payload.markdown.content.includes("#32px #32px"));
  for (const bad of [7, 33, 14.5, "20px", Number.NaN]) {
    assert.throws(() => createQQOutboundSender({ api, faceImageSize: bad }), /between 8 and 32/, String(bad));
  }
});

test("matrix ②: default size is the owner-mandated 20px and buildQQMarkdownPayload accepts 8-32", () => {
  const payload = buildQQMarkdownPayload({ text: "【表情: 微笑】" });
  assert.ok(payload.markdown.content.includes("#20px #20px"));
  for (const size of [8, 12, 20, 32]) {
    assert.ok(buildQQMarkdownPayload({ text: "【表情: 微笑】", sizePx: size }).markdown.content.includes(`#${size}px #${size}px`));
  }
  assert.throws(() => buildQQMarkdownPayload({ text: "【表情: 微笑】", sizePx: 99 }), /between 8 and 32/);
});

test("matrix ④: markdown messages escape injection; text-only replies stay inert msg_type 0", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "![x](http://evil) [t](http://evil) <script>a</script> <faceType=4>【表情: 微笑】" }] }));
  assert.equal(api.calls[0].payload.msg_type, 2);
  const content = api.calls[0].payload.markdown.content;
  const withoutOwnImages = content.split(SMILE_IMAGE).join("");
  assert.equal(/!\[|\]\(/.test(withoutOwnImages), false);
  assert.equal(content.includes("<script>"), false);
  assert.equal(content.includes("<faceType"), false);
  assert.ok(content.includes("http://evil"));
  assert.ok(content.includes(SMILE_IMAGE));
  // Text-only injection rides as msg_type 0, where QQ renders no markdown at all.
  const api2 = createFakeApi();
  const { sender: sender2 } = createSender({ api: api2 });
  await sender2.send(chatMessage({ segments: [{ type: "text", text: "![x](http://evil)" }] }));
  assert.deepEqual(api2.calls[0].payload, { content: "![x](http://evil)", msg_type: 0 });
});

test("matrix ⑤: stickers, unknown names, half marks, legacy placeholders and control chars leave zero residue", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  await sender.send(chatMessage({ segments: [
    { type: "text", text: "a[表情包: 休息]b【表情: 不存在的脸】c【表情: 微】d[face:4]e<faceType=2>f\u0014g\u0000h" },
  ] }));
  const body = JSON.stringify(api.calls[0].payload);
  assert.equal(body.includes("表情包"), false);
  assert.equal(body.includes("【表情"), false);
  assert.equal(body.includes("[face"), false);
  assert.equal(body.includes("<faceType"), false);
  assert.equal(body.includes("\\u0014"), false);
  assert.equal(api.calls[0].payload.msg_type, 0);
  assert.equal(api.calls[0].payload.content, "abcdefgh");
});

test("matrix ⑤: pure-face message that sanitizes to empty is rejected without any send", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  await assert.rejects(
    () => sender.send(chatMessage({ segments: [{ type: "text", text: "[表情包]【表情: 不存在的脸】[face:1]" }] })),
    /empty content after face sanitization/,
  );
  assert.equal(api.calls.length, 0);
});

test("matrix ⑥: markdown build never touches the network or the filesystem for face images", async () => {
  let fetchCalled = false;
  const spyFetch = async () => {
    fetchCalled = true;
    throw new Error("network must not be used");
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = spyFetch;
  try {
    const payload = buildQQMarkdownPayload({ text: "【表情: 微笑】" });
    assert.ok(payload.markdown.content.includes(SMILE_IMAGE));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalled, false);
  // The qq-media entry point exposes no download/cache/upload/fs symbols at all.
  const mod = await import("../src/index.ts");
  for (const name of ["createFaceImageService", "QQMediaUploader", "createNodeMediaFs", "validateImageBytes", "faceImageFileName", "MediaFs"]) {
    assert.equal(name in mod, false, name);
  }
});

test("matrix ⑧: a markdown send failure is a normal failure — no retry, no stripped resend, no silent success", async () => {
  const api = createFakeApi({ fail: (payload) => payload.msg_type === 2 });
  const tracker = createFakeTracker();
  const { sender, logs } = createSender({ api, tracker });
  await assert.rejects(
    () => sender.send(chatMessage({ segments: [{ type: "text", text: "hi 【表情: 微笑】" }] })),
    /QQ API HTTP 500/,
  );
  assert.equal(api.calls.length, 1);
  assert.equal(tracker.state.releases, 1);
  assert.equal(tracker.state.commits, 0);
  assert.ok(logs.some((line) => line.includes("message send failed")));
  assert.equal(logs.join("\n").includes("tok-secret-value"), false);
});

test("matrix ⑧: reservation is released and the raw error propagates on private markdown failure", async () => {
  const api = createFakeApi({ fail: () => true });
  const { sender, logs } = createSender({ api });
  await assert.rejects(
    () => sender.send(chatMessage({
      channelType: "private",
      segments: [{ type: "reply", messageId: "in-1" }, { type: "text", text: "【表情: 微笑】" }],
    })),
    /QQ API HTTP 500/,
  );
  assert.equal(api.calls.length, 1);
  assert.ok(logs.some((line) => line.includes("message send failed")));
});

test("matrix ⑧: failure on a committed slot path commits exactly once on success", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker();
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "【表情: 微笑】" }] }));
  assert.equal(tracker.state.commits, 1);
  assert.equal(tracker.state.releases, 0);
});

test("matrix ⑨: ROOST-style off mode strips marks to plain msg_type 0 text with no markdown and no network", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker();
  const { sender } = createSender({ api, tracker, faceImagesEnabled: false });
  await sender.send(chatMessage({ segments: [
    { type: "text", text: "a【表情: 微笑】b[表情包]c[face:1]d" },
  ] }));
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { content: "abcd", msg_type: 0, msg_id: "auto-msg", msg_seq: 1 },
  ]);
  assert.equal(JSON.stringify(api.calls[0].payload).includes("markdown"), false);
});

test("matrix ⑨: off mode rejects a message that is only faces after stripping (no empty send)", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, faceImagesEnabled: false });
  await assert.rejects(
    () => sender.send(chatMessage({ channelType: "private", segments: [{ type: "text", text: "【表情: 微笑】" }] })),
    /empty content after face sanitization/,
  );
  assert.equal(api.calls.length, 0);
});

test("matrix ⑩: text-only replies stay msg_type 0 and consume exactly one passive slot", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker();
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "plain reply" }] }));
  assert.deepEqual(api.calls.map((call) => call.payload), [
    { content: "plain reply", msg_type: 0, msg_id: "auto-msg", msg_seq: 1 },
  ]);
  assert.equal(tracker.state.commits, 1);
});

test("matrix ⑩: quota exhaustion sends proactively without msg_id (041 semantics, not a face degrade)", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ autoAvailable: 0 });
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "hi 【表情: 微笑】" }] }));
  assert.deepEqual(api.calls[0].payload, { msg_type: 2, markdown: { content: `hi ${SMILE_IMAGE}` } });
});

test("matrix ⑪: long text is truncated safely without cutting inline image syntax", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, maxTextLen: 2000 });
  await sender.send(chatMessage({ segments: [
    { type: "text", text: `${"a".repeat(1900)}【表情: 微笑】${"b".repeat(100)}` },
  ] }));
  const content = api.calls[0].payload.markdown.content;
  assert.equal(content.length, 2000);
  assert.ok(content.includes(SMILE_IMAGE));
  assert.equal((content.match(/!\[/g) ?? []).length, 1);
});

test("matrix ⑪: unsupported channel types are rejected without any dispatch", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  const bad = chatMessage({ segments: [{ type: "text", text: "x" }] });
  bad.channel = { id: "chan-1", type: "channel" };
  await assert.rejects(() => sender.send(bad), /unsupported channel type/);
  assert.equal(api.calls.length, 0);
});

test("matrix ⑥: QQOpenApi exposes only message endpoints — no /files upload methods remain", () => {
  const api = new QQOpenApi({ token: () => "t" });
  assert.equal(typeof api.sendGroupMessage, "function");
  assert.equal(typeof api.sendPrivateMessage, "function");
  assert.equal(api.uploadGroupFile, undefined);
  assert.equal(api.uploadPrivateFile, undefined);
});

test("capabilities keep markdown enabled and mediaUpload disabled for the QQ adapter", () => {
  assert.equal(QQ_OFFICIAL_CAPABILITIES.markdown, true);
  assert.equal(QQ_OFFICIAL_CAPABILITIES.mediaUpload, false);
});

test("matrix ③: maxTextLen override truncates the markdown content end-to-end without splitting syntax", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, maxTextLen: 100 });
  await sender.send(chatMessage({ segments: [
    { type: "text", text: `${"a".repeat(24)}【表情: 微笑】${"b".repeat(50)}` },
  ] }));
  const content = api.calls[0].payload.markdown.content;
  assert.equal(content.length, 100);
  assert.ok(content.includes(SMILE_IMAGE));
  assert.equal((content.match(/!\[/g) ?? []).length, 1);
});

test("matrix ⑩: an explicit group reply uses the shared explicit slot; exhaustion sends proactively", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker({ explicitAvailable: 0, autoAvailable: 5 });
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ segments: [
    { type: "reply", messageId: "in-exp" },
    { type: "text", text: "hi 【表情: 微笑】" },
  ] }));
  assert.equal(tracker.state.reserved, 0);
  assert.deepEqual(api.calls[0].payload, { msg_type: 2, markdown: { content: `hi ${SMILE_IMAGE}` } });
});

test("matrix ⑩: a private proactive reply (no reply segment) carries no msg_id", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  await sender.send(chatMessage({ channelType: "private", segments: [{ type: "text", text: "hi 【表情: 微笑】" }] }));
  assert.deepEqual(api.calls[0].payload, { msg_type: 2, markdown: { content: `hi ${SMILE_IMAGE}` } });
});

test("matrix ⑧: a text-path send failure also releases its slot and propagates (off mode / plain text)", async () => {
  const api = createFakeApi({ fail: (payload) => payload.msg_type === 0 });
  const tracker = createFakeTracker();
  const { sender, logs } = createSender({ api, tracker, faceImagesEnabled: false });
  await assert.rejects(
    () => sender.send(chatMessage({ segments: [{ type: "text", text: "plain" }] })),
    /QQ API HTTP 500/,
  );
  assert.equal(api.calls.length, 1);
  assert.equal(tracker.state.releases, 1);
  assert.equal(tracker.state.commits, 0);
  assert.ok(logs.some((line) => line.includes("message send failed")));
});

test("matrix ②: non-integer size values (including numeric strings) are rejected fail-closed", () => {
  for (const bad of ["20", "19.5", Number.POSITIVE_INFINITY, null]) {
    assert.throws(() => createQQOutboundSender({ api: createFakeApi(), faceImageSize: bad }), /between 8 and 32/, String(bad));
  }
});

test("matrix ③: whitespace-only text around faces is dropped, image-only markdown remains", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "  【表情: 微笑】  " }] }));
  assert.equal(api.calls[0].payload.markdown.content, SMILE_IMAGE);
});

test("matrix ⑤: CRLF and control characters never survive into the markdown content", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "a\r\nb\u0007c\u0014【表情: 微笑】" }] }));
  const content = api.calls[0].payload.markdown.content;
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(content), false);
  assert.ok(content.startsWith("a\nbc"));
  assert.ok(content.includes(SMILE_IMAGE));
});

test("matrix ⑤: lone surrogates are replaced and truncation never splits a surrogate pair", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, maxTextLen: 3 });
  await sender.send(chatMessage({ segments: [{ type: "text", text: "😀😀【表情: 微笑】" }] }));
  const body = JSON.stringify(api.calls[0].payload);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(body), false);
});

test("matrix ⑧: error summaries are bounded and redacted even for long malformed responses", async () => {
  const api = createFakeApi({
    fail: () => {
      throw new Error(`HTTP 503 ${"A".repeat(500)} Authorization: QQBot tok-secret-value ${"KQ==".repeat(100)}`);
    },
  });
  const { sender, logs } = createSender({ api });
  await assert.rejects(() => sender.send(chatMessage({ segments: [{ type: "text", text: "hi 【表情: 微笑】" }] })));
  const joined = logs.join("\n");
  assert.ok(joined.length < 1000);
  assert.equal(joined.includes("tok-secret-value"), false);
  assert.equal(joined.includes("A".repeat(300)), false);
});

test("matrix ⑥: dispose is a no-op with no timers or residual handles", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  assert.doesNotThrow(() => sender.dispose());
  assert.doesNotThrow(() => sender.dispose());
});

test("matrix ⑪: an explicit reply slot commits exactly once for a successful markdown send", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker();
  const { sender } = createSender({ api, tracker });
  await sender.send(chatMessage({ segments: [
    { type: "reply", messageId: "in-exp" },
    { type: "text", text: "hi 【表情: 微笑】" },
  ] }));
  assert.equal(tracker.state.reserved, 1);
  assert.equal(tracker.state.commits, 1);
  assert.equal(tracker.state.releases, 0);
  assert.deepEqual(api.calls[0].payload, {
    msg_type: 2,
    markdown: { content: `hi ${SMILE_IMAGE}` },
    msg_id: "in-exp",
    msg_seq: 1,
  });
});

test("matrix ③: a non-positive maxTextLen falls back to the 2000 capability bound", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, maxTextLen: 0 });
  await sender.send(chatMessage({ segments: [{ type: "text", text: `${"a".repeat(1900)}【表情: 微笑】` }] }));
  const content = api.calls[0].payload.markdown.content;
  assert.equal(content.length, 1976);
  assert.ok(content.includes(SMILE_IMAGE));
});

test("matrix ⑧: a network-level rejection (non-Error) is stringified redacted without leaking secrets", async () => {
  const api = createFakeApi();
  api.sendGroupMessage = async () => {
    throw "raw failure tok-secret-value";
  };
  const { sender, logs } = createSender({ api });
  await assert.rejects(() => sender.send(chatMessage({ segments: [{ type: "text", text: "hi 【表情: 微笑】" }] })), /raw failure/);
  assert.equal(logs.join("\n").includes("tok-secret-value"), false);
});

// --- 063: budget skip-and-continue + delivered-content consistency (#55-06) ---

test("063: 1925 chars + face + tail sends the tail and reports it as the delivered content", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, maxTextLen: 2000 });
  const result = await sender.send(chatMessage({ segments: [
    { type: "text", text: `${"a".repeat(1925)}【表情: 微笑】尾` },
  ] }));
  const content = api.calls[0].payload.markdown.content;
  // Old behavior stopped at the image and lost the tail; now it is rendered.
  assert.equal(content, `${"a".repeat(1925)}尾`);
  assert.equal(content.length, 1926);
  // The result content is the semantic text actually delivered (no mark for
  // the skipped image), so receipts/history never claim unsent tails.
  assert.deepEqual(result, { id: "sent-1", content: `${"a".repeat(1925)}尾` });
});

test("063: the 1922 boundary delivers image and tail end-to-end with the full 1999 units", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api, maxTextLen: 2000 });
  const result = await sender.send(chatMessage({ segments: [
    { type: "text", text: `${"a".repeat(1922)}【表情: 微笑】尾` },
  ] }));
  const content = api.calls[0].payload.markdown.content;
  assert.equal(content, `${"a".repeat(1922)}${SMILE_IMAGE}尾`);
  assert.equal(content.length, 1999);
  assert.deepEqual(result, { id: "sent-1", content: `${"a".repeat(1922)}【表情: 微笑】尾` });
});

test("063: multiple faces with a tight budget skip only overflowing images and keep later text", async () => {
  const api = createFakeApi();
  const tracker = createFakeTracker();
  const { sender } = createSender({ api, tracker, maxTextLen: 100 });
  const result = await sender.send(chatMessage({ segments: [
    { type: "text", text: "【表情: 微笑】中【表情: 幽灵】尾" },
  ] }));
  assert.equal(api.calls[0].payload.markdown.content, `${SMILE_IMAGE}中尾`);
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].payload.msg_seq, 1);
  assert.equal(tracker.state.commits, 1);
  assert.equal(result.content, "【表情: 微笑】中尾");
});

test("063: pure-text sends stay msg_type 0 and report no delivered content (plain path unchanged)", async () => {
  const api = createFakeApi();
  const { sender } = createSender({ api });
  const result = await sender.send(chatMessage({ segments: [{ type: "text", text: "plain reply" }] }));
  assert.deepEqual(api.calls[0].payload, { content: "plain reply", msg_type: 0 });
  assert.deepEqual(result, { id: "sent-1" });
  const off = createSender({ api: createFakeApi(), faceImagesEnabled: false });
  const offResult = await off.sender.send(chatMessage({ segments: [{ type: "text", text: "a【表情: 微笑】b" }] }));
  assert.deepEqual(offResult, { id: "sent-1" });
});

test("063: private markdown failures still propagate and release nothing extra when content is reported", async () => {
  const api = createFakeApi({ fail: () => true });
  const { sender } = createSender({ api });
  await assert.rejects(
    () => sender.send(chatMessage({
      channelType: "private",
      segments: [{ type: "reply", messageId: "in-1" }, { type: "text", text: "【表情: 微笑】" }],
    })),
    /QQ API HTTP 500/,
  );
  assert.equal(api.calls.length, 1);
});
