// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { QQ_OFFICIAL_CAPABILITIES, buildQQMarkdownPayload, toQQPayload } from "../src/index.ts";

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

test("QQ_OFFICIAL_CAPABILITIES declares markdown without media upload (043)", () => {
  assert.deepEqual(QQ_OFFICIAL_CAPABILITIES, {
    markdown: true,
    buttons: false,
    recall: false,
    edit: false,
    mediaUpload: false,
    maxTextLen: 2000,
    rateLimit: 5,
  });
});

test("buildQQMarkdownPayload renders text + inline 20px face image with empty outer content", () => {
  const payload = buildQQMarkdownPayload({ text: "前【表情: 微笑】后" });
  assert.deepEqual(payload, {
    msg_type: 2,
    markdown: {
      content: `前![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)后`,
    },
  });
});

test("buildQQMarkdownPayload keeps multiple faces inline in one message in document order", () => {
  const payload = buildQQMarkdownPayload({ text: "【表情: 微笑】中【表情: 幽灵】" });
  assert.equal(payload.markdown.content, "![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)中![幽灵 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)");
});

test("buildQQMarkdownPayload honors an explicit size and rejects out-of-range sizes", () => {
  const payload = buildQQMarkdownPayload({ text: "【表情: 微笑】", sizePx: 8 });
  assert.ok(payload.markdown.content.includes("#8px #8px"));
  assert.throws(() => buildQQMarkdownPayload({ text: "【表情: 微笑】", sizePx: 7 }), /between 8 and 32/);
  assert.throws(() => buildQQMarkdownPayload({ text: "【表情: 微笑】", sizePx: 33 }), /between 8 and 32/);
  assert.throws(() => buildQQMarkdownPayload({ text: "【表情: 微笑】", sizePx: 14.5 }), /between 8 and 32/);
});

test("buildQQMarkdownPayload escapes model markdown injection into inert fullwidth text", () => {
  const payload = buildQQMarkdownPayload({
    text: "![x](http://evil) [t](http://evil) <script>alert(1)</script> ![y #999px #999px](http://evil) #999px",
  });
  const content = payload.markdown.content;
  assert.equal(content.includes("![x"), false);
  assert.equal(content.includes("](http"), false);
  assert.equal(/!\[|\]\(/.test(content), false);
  assert.equal(content.includes("<script>"), false);
  assert.ok(content.includes("!［x］（http://evil）"));
});

test("buildQQMarkdownPayload drops stickers, unknown names, half marks and legacy placeholders", () => {
  const payload = buildQQMarkdownPayload({ text: "a[表情包: 休息]b【表情: 不存在的脸】c【表情: 微】d[face:4]e" });
  assert.equal(payload.markdown.content, "abcde");
  assert.equal(payload.markdown.content.includes("【表情"), false);
  assert.equal(payload.markdown.content.includes("[face"), false);
});

test("buildQQMarkdownPayload throws on empty sanitized content instead of sending an empty message", () => {
  assert.throws(() => buildQQMarkdownPayload({ text: "[表情包]【表情: 不存在的脸】[face:1]" }), /empty content/);
});

test("buildQQMarkdownPayload truncation never splits an inline image syntax", () => {
  const payload = buildQQMarkdownPayload({
    text: `${"a".repeat(1900)}【表情: 微笑】${"b".repeat(100)}`,
    maxTextLen: 2000,
  });
  const content = payload.markdown.content;
  assert.equal(content.length, 2000);
  const image = `![微笑 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png)`;
  assert.ok(content.includes(image));
  assert.equal((content.match(/!\[/g) ?? []).length, 1);
});

test("toQQPayload strips structured system face segments instead of emitting 0x14", () => {
  const payload = toQQPayload(
    message([
      { type: "text", text: "hi " },
      { type: "face", faceType: 1, faceId: "187", ext: "eyJ0ZXh0Ijoi5bm954G1In0=", kind: "system", name: "幽灵", display: "【表情: 幽灵】" },
      { type: "text", text: " and " },
      { type: "face", kind: "system", name: "微笑", display: "【表情: 微笑】" },
    ]),
  );
  assert.equal(payload.content, "hi  and ");
  assert.equal(payload.content.includes("\u0014"), false);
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

test("toQQPayload strips canonical markup in text and drops stickers, unknown names and half marks", () => {
  const payload = toQQPayload(message([{ type: "text", text: "a【表情: 幽灵】b[表情包: 休息]c【表情: 不存在的脸】d【表情: 微】e" }]));
  assert.equal(payload.content, "abcde");
  assert.equal(payload.content.includes("\u0014"), false);
  assert.equal(payload.content.includes("【表情"), false);
});

test("toQQPayload strips alias names and full/half colons with whitespace", () => {
  const payload = toQQPayload(message([{ type: "text", text: "【表情：强】【表情 :  OK 】" }]));
  assert.equal(payload.content, "");
  assert.equal(payload.content.includes("\u0014"), false);
});

test("toQQPayload removes legacy [face:N] placeholders and residual raw face markup", () => {
  const legacy = toQQPayload(message([{ type: "text", text: "old [face:4] and [face] tail" }]));
  assert.equal(legacy.content, "old  and  tail");
  const raw = toQQPayload(
    message([{ type: "text", text: 'model <faceType=1,faceId="187",ext="eyJ0ZXh0Ijoi5bm954G1In0="> output' }]),
  );
  assert.equal(raw.content, "model  output");
  assert.equal(raw.content.includes("\u0014"), false);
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

test("toQQPayload truncation is surrogate-safe and sanitizes lone surrogates without 0x14 residue", () => {
  const faceCut = toQQPayload(message([{ type: "text", text: "a【表情: 幽灵】bc" }]), { maxTextLen: 2 });
  assert.equal(faceCut.content, "ab");
  const faceCut3 = toQQPayload(message([{ type: "text", text: "a【表情: 幽灵】bc" }]), { maxTextLen: 3 });
  assert.equal(faceCut3.content, "abc");
  const control = toQQPayload(message([{ type: "text", text: "a\u0014\u0000b" }]));
  assert.equal(control.content, "ab");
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

function makeConnectContext() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/getAppAccessToken")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 });
    }
    if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://gateway.test/ws" }), { status: 200 });
    return new Response(JSON.stringify({ id: "sent-1" }), { status: 200 });
  };
  const socketFactory = () => ({ url: "wss://gateway.test/ws", closed: false, send() {}, close() {}, addEventListener() {} });
  const runtime = {
    log() {},
    timers: { setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: (h) => clearTimeout(h) },
    emitMessage() {},
  };
  return { calls, fetchImpl, socketFactory, runtime };
}

async function connectAdapter(options = {}) {
  const { createQQOfficialSpec } = await import("../src/index.ts");
  const { calls, fetchImpl, socketFactory, runtime } = makeConnectContext();
  const bot = await createQQOfficialSpec().connect(
    { appId: "app-1", clientSecret: "s", fetchImpl, socketFactory, now: () => 0, ...options },
    runtime,
  );
  return { bot, calls };
}

test("adapter markdown send posts one msg_type 2 body with markdown.content and no outer content", async () => {
  const { bot, calls } = await connectAdapter();
  try {
    await bot.send(message([{ type: "text", text: "hi 【表情: 幽灵】" }]));
    const sendCalls = calls.filter((call) => call.url.includes("/messages"));
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].url.includes("/v2/users/"), true);
    assert.deepEqual(sendCalls[0].body, {
      msg_type: 2,
      markdown: { content: `hi ![幽灵 #20px #20px](https://koishi.js.org/QFace/assets/qq_emoji/187/png/187.png)` },
    });
    assert.equal(JSON.stringify(sendCalls[0].body).includes("file_info"), false);
  } finally {
    await bot.close().catch(() => {});
  }
});

test("adapter faceImageSize override flows into the inline image syntax", async () => {
  const { bot, calls } = await connectAdapter({ faceImageSize: 9 });
  try {
    await bot.send(message([{ type: "text", text: "【表情: 微笑】" }]));
    const body = calls.find((call) => call.url.includes("/messages")).body;
    assert.ok(body.markdown.content.includes("#9px #9px"));
  } finally {
    await bot.close().catch(() => {});
  }
});

test("adapter rejects an out-of-range faceImageSize before connecting", async () => {
  await assert.rejects(
    () => connectAdapter({ faceImageSize: 33 }),
    /faceImageSize must be an integer between 8 and 32/,
  );
  await assert.rejects(
    () => connectAdapter({ faceImageSize: "20" }),
    /faceImageSize must be an integer between 8 and 32/,
  );
});

test("adapter faceImages=off strips face marks to plain msg_type 0 text", async () => {
  const { bot, calls } = await connectAdapter({ faceImages: "off" });
  try {
    await bot.send(message([{ type: "text", text: "a【表情: 微笑】b[表情包]c" }]));
    const body = calls.find((call) => call.url.includes("/messages")).body;
    assert.deepEqual(body, { content: "abc", msg_type: 0 });
    assert.equal(JSON.stringify(body).includes("markdown"), false);
  } finally {
    await bot.close().catch(() => {});
  }
});

test("adapter markdown send failure propagates without any degraded resend", async () => {
  const { createQQOfficialSpec } = await import("../src/index.ts");
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (url.endsWith("/getAppAccessToken")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }), { status: 200 });
    }
    if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://gateway.test/ws" }), { status: 200 });
    return new Response(JSON.stringify({ message: "rejected" }), { status: 400 });
  };
  const socketFactory = () => ({ url: "wss://gateway.test/ws", closed: false, send() {}, close() {}, addEventListener() {} });
  const bot = await createQQOfficialSpec().connect(
    { appId: "app-1", clientSecret: "s", fetchImpl, socketFactory, now: () => 0 },
    { log() {}, timers: { setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: (h) => clearTimeout(h) }, emitMessage() {} },
  );
  try {
    await assert.rejects(
      () => bot.send(message([{ type: "text", text: "hi 【表情: 微笑】" }])),
      /QQ API POST .* failed: HTTP 400/,
    );
    const messageCalls = calls.filter((url) => url.includes("/messages"));
    assert.equal(messageCalls.length, 1);
    assert.equal(calls.some((url) => url.includes("/files") || url.includes("koishi.js.org")), false);
  } finally {
    await bot.close().catch(() => {});
  }
});

test("adapter exposes no face image service or uploader on the bot object", async () => {
  const { bot } = await connectAdapter();
  try {
    assert.equal("faceImageService" in bot, false);
    assert.equal("uploader" in bot, false);
    assert.equal(typeof bot.send, "function");
    assert.equal(typeof bot.close, "function");
  } finally {
    await bot.close().catch(() => {});
  }
});
