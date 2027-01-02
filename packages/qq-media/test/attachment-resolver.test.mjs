// SPDX-License-Identifier: MPL-2.0
// Task 062: attachment resolver hardening — bounded cancel on every early
// exit (#57-08), shared deduplicated resolution (#58-12) and the usage
// ledger for attachment reference release (#57-07). All offline.
import test from "node:test";
import assert from "node:assert/strict";
import { createAttachmentResolver, downloadAttachment, resolveAttachmentOptions } from "../src/index.ts";

const URL_OK = "https://multimedia.nt.qq.com.cn/download?rkey=1";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const IMAGE_ATTACHMENT = { kind: "image", contentType: "image/png", filename: "cat.png", size: PNG.length, url: URL_OK };

function fakeBody(chunks, opts = {}) {
  const stats = { cancels: 0, reads: 0 };
  let index = 0;
  const hang = () => new Promise(() => {});
  const reader = {
    async read() {
      stats.reads += 1;
      if (opts.readHangs) return hang();
      if (opts.readError) throw opts.readError;
      if (index < chunks.length) return { done: false, value: chunks[index++] };
      return { done: true };
    },
    cancel() {
      stats.cancels += 1;
      return opts.cancelHangs ? hang() : Promise.resolve();
    },
  };
  const body = {
    getReader: () => reader,
    cancel() {
      stats.cancels += 1;
      return opts.cancelHangs ? hang() : Promise.resolve();
    },
  };
  return { stats, body };
}

function fakeResponse({ status = 200, headers = {}, chunks = [], bodyOpts = {}, body = undefined } = {}) {
  const made = body ?? fakeBody(chunks, bodyOpts);
  return {
    stats: made.stats,
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body: made.body,
  };
}

function fetchSequence(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, signal: init?.signal });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof next === "function" ? await next(calls.length) : next;
  };
  return { impl, calls };
}

function fakeStore() {
  const calls = { put: [], retain: [], release: [] };
  let counter = 0;
  return {
    calls,
    async put(options) {
      counter += 1;
      calls.put.push(options);
      return { ref: `fil_${String(counter).padStart(2, "0")}${"a".repeat(30)}`, deduped: false };
    },
    async retain(options) { calls.retain.push(options); },
    async release(options) { calls.release.push(options); },
    async dispose() {},
  };
}

function identity(overrides = {}) {
  return { platform: "qq-official", botId: "bot-1", messageId: "m-1", attachmentIndex: 0, ...overrides };
}

function makeResolver(overrides = {}) {
  const store = overrides.store ?? fakeStore();
  const clock = { now: overrides.now ?? 1_700_000_000_000 };
  const resolver = createAttachmentResolver({
    options: resolveAttachmentOptions(overrides.options ?? {}),
    fetchImpl: overrides.fetchImpl,
    filesStore: overrides.noStore ? undefined : () => store,
    log: () => {},
    now: () => clock.now,
    ...(overrides.usageTtlMs !== undefined ? { usageTtlMs: overrides.usageTtlMs } : {}),
    ...(overrides.shareTtlMs !== undefined ? { shareTtlMs: overrides.shareTtlMs } : {}),
    ...(overrides.shareMaxEntries !== undefined ? { shareMaxEntries: overrides.shareMaxEntries } : {}),
  });
  return { resolver, store, clock };
}

test("download: non-2xx early exit cancels the response body", async () => {
  const response = fakeResponse({ status: 500, chunks: [PNG] });
  const { impl } = fetchSequence([response]);
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "http status 500");
  assert.ok(response.stats.cancels >= 1, `cancel calls: ${response.stats.cancels}`);
});

test("download: oversized declared content-length cancels without reading", async () => {
  const response = fakeResponse({ headers: { "content-length": "999999" }, chunks: [] });
  const { impl } = fetchSequence([response]);
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 100 });
  assert.equal(result.reason, "content too large");
  assert.equal(response.stats.cancels, 1);
  assert.equal(response.stats.reads, 0);
});

test("download: mid-read over the byte cap cancels the reader", async () => {
  const big = new Uint8Array(512).fill(1);
  const response = fakeResponse({ chunks: [big, big] });
  const { impl } = fetchSequence([response]);
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 100 });
  assert.equal(result.reason, "content too large");
  assert.ok(response.stats.cancels >= 1);
});

test("download: read errors cancel the reader and yield a readable failure", async () => {
  const response = fakeResponse({ chunks: [PNG], bodyOpts: { readError: new Error("socket exploded") } });
  const { impl } = fetchSequence([response]);
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "download failed");
  assert.ok(response.stats.cancels >= 1);
});

test("download: empty body fails without a cancel crash", async () => {
  const response = fakeResponse({ body: { stats: { cancels: 0, reads: 0 }, body: null } });
  const { impl } = fetchSequence([response]);
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
  assert.equal(result.reason, "empty body");
});

test("download: redirect hop bodies are cancelled", async () => {
  const redirect = fakeResponse({ status: 302, headers: { location: "https://multimedia.nt.qq.com.cn/next" } });
  const ok = fakeResponse({ chunks: [PNG] });
  const { impl } = fetchSequence([redirect, ok]);
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 1000 });
  assert.equal(result.ok, true);
  assert.ok(redirect.stats.cancels >= 1);
});

test("download: a cancel that never resolves is bounded (R-009 §4)", async () => {
  const big = new Uint8Array(512).fill(1);
  const response = fakeResponse({ chunks: [big, big], bodyOpts: { cancelHangs: true } });
  const { impl } = fetchSequence([response]);
  const started = Date.now();
  const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 1000, maxBytes: 100, cancelTimeoutMs: 10 });
  const elapsed = Date.now() - started;
  assert.equal(result.reason, "content too large");
  assert.ok(elapsed < 500, `elapsed ${elapsed}ms`);
});

test("download: a stream that never ends ends at the deadline without unhandled rejections", async () => {
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const response = fakeResponse({ chunks: [PNG], bodyOpts: { readHangs: true } });
    const { impl } = fetchSequence([response]);
    const started = Date.now();
    const result = await downloadAttachment({ url: URL_OK, allowlist: ["multimedia.nt.qq.com.cn"], fetchImpl: impl, timeoutMs: 20, maxBytes: 1000, safetyMs: 20 });
    const elapsed = Date.now() - started;
    assert.equal(result.reason, "timeout");
    assert.ok(elapsed < 1000, `elapsed ${elapsed}ms`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0, `unhandled rejections: ${unhandled.length}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("shared resolution: concurrent consumers of one attachment download and retain exactly once", async () => {
  const { impl, calls } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver, store } = makeResolver({ fetchImpl: impl });
  const first = resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  const second = resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, "ok");
  assert.equal(b.status, "ok");
  assert.equal(a.ref, b.ref);
  assert.equal(calls.length, 1);
  assert.equal(store.calls.put.length, 1);
  assert.equal(store.calls.retain.length, 1);
  assert.equal(store.calls.retain[0].refKind, "message");
  assert.equal(store.calls.retain[0].refId, resolver.usageKeyOf(identity()));
  assert.ok(store.calls.retain[0].refId.startsWith("11:qq-official:5:bot-1:3:m-1:0"));
});

test("shared resolution: sequential consumers within the TTL reuse the cached result", async () => {
  const { impl, calls } = fetchSequence([fakeResponse({ chunks: [PNG] }), fakeResponse({ chunks: [PNG] })]);
  const { resolver } = makeResolver({ fetchImpl: impl });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  const again = await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  assert.equal(again.status, "ok");
  assert.equal(calls.length, 1);
});

test("shared resolution: different message/platform/bot/index never share a cache entry", async () => {
  const { impl, calls } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver } = makeResolver({ fetchImpl: impl });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity({ attachmentIndex: 1 }) });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity({ messageId: "m-2" }) });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity({ platform: "qq-official", botId: "bot-2", messageId: "m-1", attachmentIndex: 0 }) });
  assert.equal(calls.length, 4);
  const keys = new Set([
    resolver.usageKeyOf(identity()),
    resolver.usageKeyOf(identity({ attachmentIndex: 1 })),
    resolver.usageKeyOf(identity({ messageId: "m-2" })),
    resolver.usageKeyOf(identity({ platform: "qq-official", botId: "bot-2" })),
  ]);
  assert.equal(keys.size, 4);
});

test("shared resolution: failures are not cached and can be retried", async () => {
  const html = new TextEncoder().encode("<!DOCTYPE html><html></html>");
  const { impl, calls } = fetchSequence([fakeResponse({ chunks: [html] }), fakeResponse({ chunks: [PNG] })]);
  const { resolver } = makeResolver({ fetchImpl: impl });
  const first = await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  assert.equal(first.status, "unsupported");
  const second = await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  assert.equal(second.status, "ok");
  assert.equal(calls.length, 2);
});

test("shared resolution: cached results expire after the TTL", async () => {
  const { impl, calls } = fetchSequence([fakeResponse({ chunks: [PNG] }), fakeResponse({ chunks: [PNG] })]);
  const { resolver, clock } = makeResolver({ fetchImpl: impl, shareTtlMs: 50 });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  clock.now += 100;
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  assert.equal(calls.length, 2);
});

test("usage ledger: turn-end release releases only the message's own unclaimed usages", async () => {
  const { impl } = fetchSequence([fakeResponse({ chunks: [PNG] }), fakeResponse({ chunks: [PNG] })]);
  const { resolver, store } = makeResolver({ fetchImpl: impl });
  const ref = (await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() })).ref;
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity({ messageId: "m-9" }) });
  const released = await resolver.releaseMessageUsages({ platform: "qq-official", botId: "bot-1", messageId: "m-1" });
  assert.equal(released, 1);
  assert.deepEqual(store.calls.release, [{ ref, refKind: "message", refId: resolver.usageKeyOf(identity()) }]);
  const again = await resolver.releaseMessageUsages({ platform: "qq-official", botId: "bot-1", messageId: "m-1" });
  assert.equal(again, 0);
  assert.equal(store.calls.release.length, 1);
  // Other messages and other bots are untouched by this release.
  const otherBot = await resolver.releaseMessageUsages({ platform: "qq-official", botId: "bot-2", messageId: "m-1" });
  assert.equal(otherBot, 0);
  assert.equal(store.calls.release.length, 1);
});

test("usage ledger: claimed usages survive turn-end release and TTL sweeps", async () => {
  const { impl } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver, store, clock } = makeResolver({ fetchImpl: impl, usageTtlMs: 100 });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  const key = resolver.usageKeyOf(identity());
  assert.equal(resolver.claimUsage(key), true);
  assert.equal(await resolver.releaseMessageUsages({ platform: "qq-official", botId: "bot-1", messageId: "m-1" }), 0);
  clock.now += 1000;
  assert.equal(await resolver.sweepExpired(), 0);
  assert.equal(store.calls.release.length, 0);
  // Claiming is idempotent and unknown keys report false.
  assert.equal(resolver.claimUsage(key), false);
});

test("usage ledger: TTL sweep releases expired unclaimed usages", async () => {
  const { impl } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver, store, clock } = makeResolver({ fetchImpl: impl, usageTtlMs: 100 });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  clock.now += 150;
  assert.equal(await resolver.sweepExpired(), 1);
  assert.equal(store.calls.release.length, 1);
});

test("legacy resolve keeps the plain messageId refId (adapter contract)", async () => {
  const { impl } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver, store } = makeResolver({ fetchImpl: impl });
  const content = await resolver.resolve({ attachment: IMAGE_ATTACHMENT, messageId: "msg-1" });
  assert.equal(content.status, "ok");
  assert.equal(store.calls.retain[0].refId, "msg-1");
  // Nothing is tracked in the ledger for legacy resolutions.
  assert.equal(await resolver.releaseMessageUsages({ platform: "qq-official", botId: "bot-1", messageId: "msg-1" }), 0);
});

test("shared resolution: unusable identity falls back to the legacy path", async () => {
  const { impl } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver, store } = makeResolver({ fetchImpl: impl });
  const content = await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, platform: "", botId: "bot-1", messageId: "m-1", attachmentIndex: 0 });
  assert.equal(content.status, "ok");
  assert.equal(store.calls.retain[0].refId, "m-1");
  assert.equal(resolver.usageKeyOf({ platform: "", botId: "b", messageId: "m", attachmentIndex: 0 }), undefined);
  const long = "x".repeat(300);
  assert.equal(resolver.usageKeyOf({ platform: long, botId: "b", messageId: "m", attachmentIndex: 0 }), undefined);
});

test("shared resolution: dispose clears in-flight state and blocks new resolutions", async () => {
  const { impl } = fetchSequence([fakeResponse({ chunks: [PNG] })]);
  const { resolver } = makeResolver({ fetchImpl: impl });
  await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  resolver.dispose();
  const after = await resolver.resolveShared({ attachment: IMAGE_ATTACHMENT, ...identity() });
  assert.equal(after, undefined);
});
