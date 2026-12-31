// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { QQ_OFFICIAL_CAPABILITIES, toQQPayload } from "../src/index.ts";

function message(segments) {
  return {
    id: "m1",
    platform: "qq-official",
    botId: "app-1",
    channel: { id: "c1", type: "private" },
    sender: { id: "u1" },
    segments,
    timestamp: 1,
  };
}

test("toQQPayload concatenates text and markdown segments with msg_type 0", () => {
  const payload = toQQPayload(
    message([
      { type: "text", text: "hello " },
      { type: "markdown", text: "**world**" },
      { type: "text", text: "!" },
    ]),
  );
  assert.deepEqual(payload, { content: "hello **world**!", msg_type: 0 });
});

test("toQQPayload maps reply segments to msg_id and ignores other segments", () => {
  const payload = toQQPayload(
    message([
      { type: "reply", messageId: "incoming-1" },
      { type: "mention", userId: "u2" },
      { type: "image", url: "https://example.test/a.png" },
      { type: "text", text: "answer" },
    ]),
  );
  assert.deepEqual(payload, { content: "answer", msg_type: 0, msg_id: "incoming-1" });
});

test("toQQPayload preserves empty content and supports optional truncation", () => {
  assert.deepEqual(toQQPayload(message([])), { content: "", msg_type: 0 });
  const truncated = toQQPayload(message([{ type: "text", text: "abcdef" }]), { maxTextLen: 3 });
  assert.equal(truncated.content, "abc");
});

test("QQ_OFFICIAL_CAPABILITIES declares first-stage text capabilities", () => {
  assert.deepEqual(QQ_OFFICIAL_CAPABILITIES, {
    markdown: false,
    buttons: false,
    recall: false,
    edit: false,
    mediaUpload: false,
    maxTextLen: 2000,
    rateLimit: 5,
  });
});

test("toQQPayload encodes structured system face segments into native 0x14 pairs", () => {
  const payload = toQQPayload(
    message([
      { type: "text", text: "hi " },
      { type: "face", faceType: 1, faceId: "187", ext: "eyJ0ZXh0Ijoi5bm954G1In0=", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " and " },
      { type: "face", kind: "system", name: "微笑", display: "【表情: 微笑】" },
    ]),
  );
  assert.deepEqual([...payload.content].map((c) => c.codePointAt(0)), [104, 105, 32, 0x14, 187, 32, 97, 110, 100, 32, 0x14, 14]);
  assert.equal(payload.content.includes("【表情"), false);
});

test("toQQPayload renders legacy or unknown face segments as a safe placeholder without faceType digits", () => {
  const payload = toQQPayload(
    message([
      { type: "text", text: "hi " },
      { type: "face", faceType: 4 },
      { type: "text", text: " / " },
      { type: "face", kind: "sticker", name: "休息", display: "[表情包: 休息]" },
    ]),
  );
  assert.equal(payload.content, "hi [表情] / ");
  assert.equal(payload.content.includes("[face:"), false);
  assert.equal(payload.content.includes("\u0014"), false);
});

test("toQQPayload encodes canonical markup in text and drops stickers, unknown names and half marks", () => {
  const payload = toQQPayload(message([{ type: "text", text: "a【表情: 幽灵】b[表情包: 休息]c【表情: 不存在的脸】d【表情: 微】e" }]));
  assert.deepEqual([...payload.content].map((c) => c.codePointAt(0)), [97, 0x14, 187, 98, 99, 100, 101]);
});

test("toQQPayload accepts alias names and full/half colons with whitespace", () => {
  const payload = toQQPayload(message([{ type: "text", text: "【表情：强】【表情 :  OK 】" }]));
  assert.deepEqual([...payload.content].map((c) => c.codePointAt(0)), [0x14, 76, 0x14, 124]);
});

test("toQQPayload removes legacy [face:N] placeholders and residual raw face markup", () => {
  const legacy = toQQPayload(message([{ type: "text", text: "old [face:4] and [face] tail" }]));
  assert.equal(legacy.content, "old  and  tail");
  const raw = toQQPayload(
    message([{ type: "text", text: 'model <faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0="> output' }]),
  );
  assert.deepEqual([...raw.content].map((c) => c.codePointAt(0)), [109, 111, 100, 101, 108, 32, 0x14, 187, 32, 111, 117, 116, 112, 117, 116]);
  const malformed = toQQPayload(message([{ type: "text", text: "bad <faceType= unclosed <faceType=2" }]));
  assert.equal(malformed.content.includes("<faceType="), false);
  assert.equal(malformed.content, "bad  unclosed 2");
  const adversarial = toQQPayload(
    message([
      { type: "face", faceType: "<faceType=4>" },
      { type: "text", text: "<faceType=" },
    ]),
  );
  assert.equal(adversarial.content.includes("<faceType="), false);
});

test("toQQPayload strips face marks on markdown-safe channels instead of injecting control chars", () => {
  const payload = toQQPayload(
    message([{ type: "text", text: "a【表情: 幽灵】b[表情包]c[face:4]d" }]),
    { markdownSafe: true },
  );
  assert.equal(payload.content, "abcd");
  assert.equal(payload.content.includes("\u0014"), false);
});

test("toQQPayload honors an injected codec instead of the QQ codec", () => {
  const calls = [];
  const codec = {
    platform: "fake",
    supportsNativeFaces: false,
    markdownSafe: false,
    renderOutbound: (text) => {
      calls.push(text);
      return "fake";
    },
    stripFaceMarks: (text) => text,
  };
  const payload = toQQPayload(message([{ type: "text", text: "【表情: 微笑】" }]), { faceCodec: codec });
  assert.equal(payload.content, "fake");
  assert.equal(calls.length, 1);
});

test("toQQPayload truncation is surrogate-safe, pair-safe and sanitizes lone surrogates", () => {
  // "a" + 0x14 + 187 + "bc": cutting at 2 would leave a dangling 0x14
  const faceCut = toQQPayload(message([{ type: "text", text: "a【表情: 幽灵】bc" }]), { maxTextLen: 2 });
  assert.equal(faceCut.content, "a");
  const faceCut3 = toQQPayload(message([{ type: "text", text: "a【表情: 幽灵】bc" }]), { maxTextLen: 3 });
  assert.deepEqual([...faceCut3.content].map((c) => c.codePointAt(0)), [97, 0x14, 187]);
  const emoji = toQQPayload(message([{ type: "text", text: "😀😀" }]), { maxTextLen: 3 });
  assert.equal(emoji.content, "😀");
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji.content), false);
  assert.equal(toQQPayload(message([{ type: "text", text: "😀abc" }]), { maxTextLen: 1 }).content, "");
  assert.equal(toQQPayload(message([{ type: "text", text: "a😀bc" }]), { maxTextLen: 2 }).content, "a");
  const lone = toQQPayload(message([{ type: "text", text: "x\uD800y" }]));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(lone.content), false);
  assert.ok(lone.content.includes("\uFFFD"));
});

test("adapter send rejects messages whose sanitized content is empty", async () => {
  const { createQQOfficialSpec } = await import("../src/index.ts");
  const fetchImpl = async (url) => {
    if (url.endsWith("/getAppAccessToken")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 });
    }
    if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://gateway.test/ws" }), { status: 200 });
    return new Response(JSON.stringify({ id: "sent-1" }), { status: 200 });
  };
  const socketFactory = () => ({ url: "wss://gateway.test/ws", closed: false, send() {}, close() {}, addEventListener() {} });
  const bot = await createQQOfficialSpec().connect(
    { appId: "app-1", clientSecret: "s", fetchImpl, socketFactory, now: () => 0 },
    {
      log() {},
      timers: { setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: (h) => clearTimeout(h) },
      emitMessage() {},
    },
  );
  await assert.rejects(
    () => bot.send(message([{ type: "face", kind: "sticker", display: "[表情包]" }])),
    /empty content after face sanitization/,
  );
  const receipt = await bot.send(message([{ type: "text", text: "hi" }]));
  assert.equal(receipt.id, "sent-1");
  await bot.close().catch(() => {});
});
