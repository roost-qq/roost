// SPDX-License-Identifier: MPL-2.0
// Task 044: QQ inbound attachment parsing, URL security and the in-memory
// attachment downloader/resolver (`attachments.resolve@1`). All offline:
// fetch is a stub, files.store is a stub, no filesystem access.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ATTACHMENT_MAX_COUNT,
  DEFAULT_ATTACHMENT_TIMEOUT_MS,
  DEFAULT_ATTACHMENT_HOSTS,
  attachmentPlaceholder,
  bytesToBase64,
  createAttachmentResolver,
  downloadAttachment,
  inboundAttachmentAllowlist,
  looksLikeMarkup,
  normalizeDispatch,
  parseAttachments,
  resolveAttachmentOptions,
  sanitizeAttachmentFilename,
  sanitizeFileText,
  sniffImageMime,
  truncateFileText,
  validateAttachmentUrl,
} from "../src/index.ts";

const CTX = { appId: "app-1", now: () => 1_700_000_000_000 };
const URL_OK = "https://multimedia.nt.qq.com.cn/download?appid=1&rkey=abc";

function response(options = {}) {
  const body = options.body ?? new Uint8Array([1, 2, 3]);
  const headers = { ...(options.headers ?? {}) };
  return new Response(new Blob([body]), { status: options.status ?? 200, headers });
}

test("parseAttachments normalizes official attachment shapes into typed metadata", () => {
  const parsed = parseAttachments({
    list: [
      { content_type: "image/png", filename: " sticker .png ", url: URL_OK, size: 2048, width: 300, height: 200 },
      { content_type: "voice", url: URL_OK, voice_wav_url: "https://example.test/wav", asr_refer_text: "参考" },
      { content_type: "file", filename: "notes.txt", url: URL_OK, size: 12 },
      { content_type: "video/mp4", url: URL_OK },
      { content_type: "sticker/weird", filename: "[怪]" },
    ],
  });
  assert.deepEqual(parsed.map((a) => a.kind), ["image", "voice", "file", "video", "other"]);
  assert.equal(parsed[0].filename, "sticker .png");
  assert.equal(parsed[0].size, 2048);
  assert.equal(parsed[0].width, 300);
  assert.equal(parsed[0].height, 200);
  assert.equal(parsed[0].url, URL_OK);
  // voice extras are not carried; only normalized metadata survives
  assert.equal(parsed[1].contentType, "voice");
  assert.equal(parsed[1].url, URL_OK);
  assert.equal(parsed[4].kind, "other");
});

test("attachment URL security: only https + allowlisted host, no credentials/ports", () => {
  const allow = DEFAULT_ATTACHMENT_HOSTS;
  assert.equal(validateAttachmentUrl({ url: URL_OK, allowlist: allow }), URL_OK);
  // Subdomains of an allowlisted host are allowed by design…
  const subdomain = "https://download.multimedia.nt.qq.com.cn/download";
  assert.equal(typeof validateAttachmentUrl({ url: subdomain, allowlist: allow }), "string");
  // …while unrelated hosts and every unsafe shape are refused.
  assert.equal(validateAttachmentUrl({ url: "https://multimedia.nt.qq.com.cn.evil.test/download", allowlist: allow }), undefined);
  const rejects = [
    "http://multimedia.nt.qq.com.cn/download",
    "data:image/png;base64,AAA",
    "file:///etc/passwd",
    "https://user:pass@multimedia.nt.qq.com.cn/download",
    "https://multimedia.nt.qq.com.cn:8443/download",
    "https://evil.example.test/download",
    "not a url",
    "",
    `https://multimedia.nt.qq.com.cn/${"x".repeat(3000)}`,
  ];
  for (const url of rejects) {
    assert.equal(validateAttachmentUrl({ url, allowlist: allow }), undefined, url);
  }
});

test("pure-attachment messages become valid, triggerable messages with placeholders", () => {
  const group = normalizeDispatch(
    "GROUP_AT_MESSAGE_CREATE",
    {
      id: "msg-g-img",
      group_openid: "g1",
      content: "",
      author: { member_openid: "m1" },
      attachments: [{ content_type: "image/png", filename: "photo.png", url: URL_OK }],
    },
    CTX,
  );
  assert.ok(group);
  assert.deepEqual(group.segments, [{ type: "text", text: "" }, { type: "text", text: "[图片: photo.png]" }]);
  assert.equal(group.attachments.length, 1);
  assert.equal(group.attachments[0].url, URL_OK);
  const file = normalizeDispatch(
    "C2C_MESSAGE_CREATE",
    {
      id: "msg-p-file",
      content: "帮我看看",
      author: { user_openid: "u1" },
      attachments: [{ content_type: "file", filename: "a.txt", url: URL_OK }, { content_type: "voice" }],
    },
    CTX,
  );
  assert.ok(file);
  const text = file.segments.map((s) => s.text ?? "").join("");
  assert.ok(text.startsWith("帮我看看"));
  assert.ok(text.includes("[文件: a.txt]"));
  assert.ok(text.includes("[语音]"));
});

test("malformed/duplicate attachment lists are bounded and never throw", () => {
  const list = [
    null,
    "junk",
    { content_type: "image/png", url: URL_OK, filename: "a.png" },
    { content_type: "", url: URL_OK },
    { content_type: "image/" + "x".repeat(200), url: URL_OK },
    ...Array.from({ length: 20 }, (_, i) => ({ content_type: "image/png", filename: `b${i}.png`, url: URL_OK })),
  ];
  const parsed = parseAttachments({ list });
  assert.equal(parsed.length, ATTACHMENT_MAX_COUNT);
  assert.equal(parsed.every((a) => a.kind !== undefined), true);
});

test("attachment filenames are sanitized: controls, separators and length", () => {
  assert.equal(sanitizeAttachmentFilename("..\\..\\evil.png"), ".. .. evil.png");
  assert.equal(sanitizeAttachmentFilename("a\u0000b\u202ec\r\n.png"), "abc.png");
  const long = sanitizeAttachmentFilename("x".repeat(300));
  assert.equal([...long].length, 64);
  assert.equal(sanitizeAttachmentFilename(42), "");
});

test("attachmentPlaceholder renders bounded readable labels", () => {
  assert.equal(attachmentPlaceholder({ kind: "image", contentType: "image/png", filename: "cat.png", size: 1 }), "[图片: cat.png]");
  assert.equal(attachmentPlaceholder({ kind: "file", contentType: "file", filename: "", size: 0 }), "[文件]");
  assert.equal(attachmentPlaceholder({ kind: "voice", contentType: "voice", filename: "", size: 0 }), "[语音]");
  assert.equal(attachmentPlaceholder({ kind: "video", contentType: "video/mp4", filename: "v.mp4", size: 0 }), "[视频]");
});

function fetchSequence(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  };
  return { impl, calls };
}

test("downloadAttachment: bounded success, size caps, bad status and off-allowlist redirects", async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]);
  {
    const { impl, calls } = fetchSequence([response({ body: bytes })]);
    const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
    assert.equal(result.ok, true);
    assert.deepEqual([...result.bytes], [...bytes]);
    assert.equal(calls[0].init.redirect, "manual");
  }
  {
    const { impl } = fetchSequence([response({ headers: { "content-length": "5000" } })]);
    const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "content too large");
  }
  {
    const big = new Uint8Array(300).fill(7);
    const { impl } = fetchSequence([response({ body: big })]);
    const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 1000, maxBytes: 100 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "content too large");
  }
  {
    const { impl } = fetchSequence([response({ status: 404 })]);
    const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "http status 404");
  }
  {
    // 302 to a non-allowlisted host must be refused before the next fetch.
    const { impl, calls } = fetchSequence([
      response({ status: 302, headers: { location: "https://evil.example.test/x" } }),
    ]);
    const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "redirect outside allowlist");
    assert.equal(calls.length, 1);
  }
  {
    // A same-allowlist redirect chain is followed and each hop re-validated.
    const { impl, calls } = fetchSequence([
      response({ status: 302, headers: { location: "https://download.multimedia.nt.qq.com.cn/next" } }),
      response({ body: bytes }),
    ]);
    const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "https://download.multimedia.nt.qq.com.cn/next");
  }
});

test("downloadAttachment: timeout aborts and reports without throwing", async () => {
  // A fetch stub that honors its AbortSignal like the platform fetch does.
  const impl = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
  });
  const result = await downloadAttachment({ url: URL_OK, allowlist: DEFAULT_ATTACHMENT_HOSTS, fetchImpl: impl, timeoutMs: 50, maxBytes: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout or cancelled");
});

test("magic-byte sniffing accepts vision formats and rejects markup impostors", () => {
  assert.equal(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 0])), "image/png");
  assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])), "image/jpeg");
  assert.equal(sniffImageMime(new TextEncoder().encode("GIF89a....GIF89a")), "image/gif");
  assert.equal(sniffImageMime(new TextEncoder().encode("RIFF1234WEBPVP8 ")), "image/webp");
  assert.equal(sniffImageMime(new TextEncoder().encode("MZ..............")), undefined);
  assert.equal(looksLikeMarkup(new TextEncoder().encode("<!DOCTYPE html><html>")), true);
  assert.equal(looksLikeMarkup(new TextEncoder().encode("  <svg xmlns='x'>")), true);
  assert.equal(looksLikeMarkup(new TextEncoder().encode("plain text")), false);
});

test("bytesToBase64 matches Buffer-free chunked encoding", () => {
  const bytes = new Uint8Array(70000).map((_, i) => i % 251);
  assert.equal(bytesToBase64(bytes), btoa(String.fromCharCode(...bytes)));
});

function fakeFilesStore() {
  const calls = { put: [], retain: [], failPut: false };
  return {
    calls,
    async put(options) {
      if (calls.failPut) throw new Error("store offline");
      calls.put.push(options);
      return { ref: `fil_${"ab".repeat(16)}`, deduped: false };
    },
    async retain(options) {
      calls.retain.push(options);
    },
    async release() {},
    async dispose() {},
  };
}

function makeResolverOptions(overrides = {}) {
  return resolveAttachmentOptions(overrides);
}

test("resolver: image ok path returns data URL and registers files.store@1 usage", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const { impl } = fetchSequence([response({ body: png, headers: { "content-type": "image/png" } })]);
  const store = fakeFilesStore();
  const resolver = createAttachmentResolver({
    options: makeResolverOptions(),
    fetchImpl: impl,
    filesStore: () => store,
    log: () => {},
  });
  const content = await resolver.resolve({ attachment: { kind: "image", contentType: "image/png", filename: "cat.png", size: png.length, url: URL_OK }, messageId: "msg-1" });
  assert.equal(content.status, "ok");
  assert.equal(content.kind, "image");
  assert.equal(content.mimeType, "image/png");
  assert.equal(content.dataUrl, `data:image/png;base64,${bytesToBase64(png)}`);
  assert.equal(store.calls.put.length, 1);
  assert.equal(store.calls.put[0].kind, "inbound-attachment");
  assert.equal(store.calls.put[0].contentType, "image/png");
  assert.equal(store.calls.retain[0].refKind, "message");
  assert.equal(store.calls.retain[0].refId, "msg-1");
  assert.equal(content.ref, store.calls.put[0] && `fil_${"ab".repeat(16)}`);
});

test("resolver: storage failure degrades to model-visible content without ref", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 0]);
  const { impl } = fetchSequence([response({ body: png })]);
  const store = fakeFilesStore();
  store.calls.failPut = true;
  const resolver = createAttachmentResolver({ options: makeResolverOptions(), fetchImpl: impl, filesStore: () => store, log: () => {} });
  const content = await resolver.resolve({ attachment: { kind: "image", contentType: "image/png", filename: "", size: 1, url: URL_OK }, messageId: "msg-1" });
  assert.equal(content.status, "ok");
  assert.equal(content.ref, undefined);
});

test("resolver: html impostor, wrong format and download failures yield readable unsupported outcomes", async () => {
  const html = new TextEncoder().encode("<!DOCTYPE html><html><body>login</body></html>");
  const { impl } = fetchSequence([
    response({ body: html, headers: { "content-type": "image/png" } }),
    response({ body: new TextEncoder().encode("MZ............"), headers: { "content-type": "image/png" } }),
    response({ status: 500 }),
  ]);
  const resolver = createAttachmentResolver({ options: makeResolverOptions(), fetchImpl: impl, log: () => {} });
  const attachment = { kind: "image", contentType: "image/png", filename: "fake.png", size: 10, url: URL_OK };
  const htmlResult = await resolver.resolve({ attachment, messageId: "m" });
  assert.equal(htmlResult.status, "unsupported");
  assert.ok(htmlResult.reason.includes("not a supported image format"));
  const exeResult = await resolver.resolve({ attachment, messageId: "m" });
  assert.equal(exeResult.status, "unsupported");
  const statusResult = await resolver.resolve({ attachment, messageId: "m" });
  assert.equal(statusResult.status, "unsupported");
  assert.equal(statusResult.reason, "http status 500");
});

test("resolver: text file extraction is bounded, sanitized and wrapped by the agent later", async () => {
  const text = "第一行\nsecond\r\nline\twith tabs";
  const { impl } = fetchSequence([response({ body: new TextEncoder().encode(text), headers: { "content-type": "text/plain" } })]);
  const resolver = createAttachmentResolver({ options: makeResolverOptions(), fetchImpl: impl, log: () => {} });
  const content = await resolver.resolve({ attachment: { kind: "file", contentType: "text/plain", filename: "note.txt", size: 30, url: URL_OK }, messageId: "m" });
  assert.equal(content.status, "ok");
  assert.equal(content.kind, "file-text");
  assert.ok(content.text.includes("第一行"));
  assert.ok(content.text.includes("second\nline"));
  assert.ok(content.text.includes("with tabs"));
  assert.equal(content.truncated, false);
});

test("resolver: binary file, NUL payload, missing url and non-text extensions never parse", async () => {
  const binary = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3]);
  const { impl } = fetchSequence([
    response({ body: binary, headers: { "content-type": "text/plain" } }),
    response({ body: new TextEncoder().encode("ok"), headers: { "content-type": "text/plain" } }),
  ]);
  const resolver = createAttachmentResolver({ options: makeResolverOptions(), fetchImpl: impl, log: () => {} });
  const nul = await resolver.resolve({ attachment: { kind: "file", contentType: "text/plain", filename: "trap.txt", size: 8, url: URL_OK }, messageId: "m" });
  assert.equal(nul.status, "unsupported");
  assert.ok(nul.reason.includes("binary"));
  const notText = await resolver.resolve({ attachment: { kind: "file", contentType: "application/octet-stream", filename: "thing.bin", size: 8, url: URL_OK }, messageId: "m" });
  assert.equal(notText.status, "unsupported");
  assert.equal(notText.reason.includes("binary or unsupported"), true);
  const noUrl = await resolver.resolve({ attachment: { kind: "image", contentType: "image/png", filename: "", size: 0 }, messageId: "m" });
  assert.equal(noUrl, undefined);
});

test("resolver: voice/video unsupported, mode off disabled, dispose stops resolution", async () => {
  const { impl } = fetchSequence([]);
  const resolver = createAttachmentResolver({ options: makeResolverOptions(), fetchImpl: impl, log: () => {} });
  const voice = await resolver.resolve({ attachment: { kind: "voice", contentType: "voice", filename: "", size: 0, url: URL_OK }, messageId: "m" });
  assert.equal(voice.status, "unsupported");
  resolver.dispose();
  const afterDispose = await resolver.resolve({ attachment: { kind: "image", contentType: "image/png", filename: "x", size: 0, url: URL_OK }, messageId: "m" });
  assert.equal(afterDispose, undefined);
  const off = createAttachmentResolver({ options: makeResolverOptions({ mode: "off" }), fetchImpl: impl, log: () => {} });
  assert.equal(await off.resolve({ attachment: { kind: "image", contentType: "image/png", filename: "x", size: 0, url: URL_OK }, messageId: "m" }), undefined);
});

test("resolver: oversized image (incremental cap) and declared-size budget stay un-downloaded", async () => {
  const big = new Uint8Array(2048).fill(1);
  const { impl } = fetchSequence([response({ body: big })]);
  const resolver = createAttachmentResolver({ options: makeResolverOptions({ maxImageBytes: 100 }), fetchImpl: impl, log: () => {} });
  const content = await resolver.resolve({ attachment: { kind: "image", contentType: "image/png", filename: "big.png", size: 2048, url: URL_OK }, messageId: "m" });
  assert.equal(content.status, "unsupported");
  assert.equal(content.reason, "content too large");
});

test("attachment options validation is fail-closed", () => {
  assert.throws(() => resolveAttachmentOptions({ mode: "on" }), /mode/);
  assert.throws(() => resolveAttachmentOptions({ hostAllowlist: "multimedia.nt.qq.com.cn" }), /hostAllowlist/);
  assert.throws(() => resolveAttachmentOptions({ timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => resolveAttachmentOptions({ maxImageBytes: -1 }), /maxImageBytes/);
  const resolved = resolveAttachmentOptions({ hostAllowlist: ["Example.ORG"], timeoutMs: 5000, maxFileBytes: 2048 });
  assert.deepEqual([...resolved.hostAllowlist].sort(), [...DEFAULT_ATTACHMENT_HOSTS, "example.org"].sort());
  assert.equal(resolved.timeoutMs, 5000);
  assert.equal(resolved.maxFileBytes, 2048);
  assert.equal(DEFAULT_ATTACHMENT_TIMEOUT_MS, 10_000);
  const allowlist = inboundAttachmentAllowlist(["Extra.Example"]);
  assert.ok(allowlist.includes("extra.example"));
  assert.ok(allowlist.includes("multimedia.nt.qq.com.cn"));
  assert.throws(() => inboundAttachmentAllowlist("bad"), /hostAllowlist/);
});

test("file text sanitization and truncation are surrogate-safe and bounded", () => {
  const dirty = "a\u202Ereverse\uFEFF b\r\nc\u0001d\uFFFD\ud83d";
  const clean = sanitizeFileText({ text: dirty });
  assert.ok(!clean.includes("\u202E"));
  assert.ok(!clean.includes("\uFEFF"));
  assert.ok(clean.includes("\n"));
  const long = "好".repeat(50);
  const bounded = truncateFileText({ text: long, maxChars: 10 });
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.text.startsWith("好".repeat(10)));
  assert.ok(bounded.text.includes("已截断"));
  const mixed = "ok\ud83d\ude00 tail";
  const kept = truncateFileText({ text: mixed, maxChars: 4 });
  assert.equal([...kept.text.replace("\n…[内容已截断]", "")].length, 4);
});
