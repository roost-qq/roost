// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACTS } from "@roost/sdk";
import { createAttachmentResolver, resolveAttachmentOptions } from "@roost/qq-media";
import { STICKER_GALLERY_SERVICE } from "@roost/sticker-gallery";
import { RuntimeError, createRoostRuntime, loadRuntimeConfig } from "../src/index.ts";

const AI_KEY = "sk-sticker-runtime-key-1234567890";

function baseEnv(dataDir, extra = {}) {
  return {
    ROOST_AI_BASE_URL: "https://ai.example.test/v1",
    ROOST_AI_API_KEY: AI_KEY,
    ROOST_AI_MODEL: "mock-model",
    ROOST_AI_MAX_RETRIES: "0",
    ROOST_AI_TIMEOUT_MS: "2000",
    ROOST_DATA_DIR: dataDir,
    ...extra,
  };
}

function makePng(width, height, targetLength = 5120) {
  const header = new Uint8Array(33);
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  header[11] = 13;
  header.set([0x49, 0x48, 0x44, 0x52], 12);
  header[16] = (width >>> 24) & 0xff;
  header[17] = (width >>> 16) & 0xff;
  header[18] = (width >>> 8) & 0xff;
  header[19] = width & 0xff;
  header[20] = (height >>> 24) & 0xff;
  header[21] = (height >>> 16) & 0xff;
  header[22] = (height >>> 8) & 0xff;
  header[23] = height & 0xff;
  header[24] = 8;
  header[25] = 6;
  const out = new Uint8Array(Math.max(targetLength, header.byteLength));
  out.fill(0x01);
  out.set(header, 0);
  return out;
}

function aiReply(text) {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], model: "mock-model" }),
    { status: 200 },
  );
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-sticker-runtime-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
}

test("runtime always mounts files.store@1 and keeps the sticker gallery off by default", async () => {
  await withTempDir(async (dataDir) => {
    const rt = await createRoostRuntime({ env: baseEnv(dataDir), fetchImpl: async () => aiReply("ok") });
    try {
      const store = rt.ctx.get(CONTRACTS.filesStore);
      assert.ok(store, "runtime must always provide files.store@1");
      assert.equal(rt.ctx.get(STICKER_GALLERY_SERVICE), undefined);
      assert.equal(rt.summary.stickerGallery, "off");
      assert.equal(rt.summary.stickerMaxPerHour, 30);
      assert.equal(rt.summary.stickerMaxEntries, 500);
      assert.ok(rt.summary.modules.includes("filestore"));
      assert.ok(!rt.summary.modules.includes("sticker-gallery"));
      assert.ok(rt.status().fibers.includes("filestore"));
      assert.ok(!rt.status().fibers.includes("sticker-gallery"));

      const png = makePng(10, 10);
      const put = await store.put({ kind: "sticker", bytes: png });
      const got = await store.getBytes(put.ref);
      assert.deepEqual(got.bytes, png);
      const stats = await store.stats();
      assert.equal(stats.perKind.sticker.count, 1);
    } finally {
      await rt.dispose();
    }
  });
});

function assertInvalidEnv(key, values) {
  for (const value of values) {
    assert.throws(
      () => loadRuntimeConfig({ env: baseEnv("/tmp/data", { [key]: value }), mode: "local" }),
      (error) => error instanceof RuntimeError && error.code === "ROOST-E-RUNTIME-002"
        && error.message.includes(key)
        && (String(value).length === 0 || !error.message.includes(String(value))),
    );
  }
}

test("sticker gallery env defaults, parsing, overrides and 002 rejection without value echo", () => {
  const defaults = loadRuntimeConfig({ env: baseEnv("/tmp/data"), mode: "local" });
  assert.deepEqual(defaults.stickerGallery, { mode: "off", maxPerHour: 30, maxEntries: 500 });
  assert.equal(defaults.summary.stickerGallery, "off");
  assert.equal(defaults.summary.stickerMaxPerHour, 30);
  assert.equal(defaults.summary.stickerMaxEntries, 500);
  assert.ok(!defaults.summary.modules.includes("sticker-gallery"));

  const configured = loadRuntimeConfig({
    env: baseEnv("/tmp/data", {
      ROOST_STICKER_GALLERY: " AUTO ",
      ROOST_STICKER_GALLERY_MAX_PER_HOUR: "5",
      ROOST_STICKER_GALLERY_MAX_ENTRIES: "100",
    }),
    mode: "local",
  });
  assert.deepEqual(configured.stickerGallery, { mode: "auto", maxPerHour: 5, maxEntries: 100 });
  assert.equal(configured.summary.stickerGallery, "auto");
  assert.equal(configured.summary.stickerMaxPerHour, 5);
  assert.equal(configured.summary.stickerMaxEntries, 100);
  assert.ok(configured.summary.modules.includes("sticker-gallery"));
  assert.ok(!JSON.stringify(configured.summary).includes(AI_KEY));

  const overridden = loadRuntimeConfig({
    env: baseEnv("/tmp/data", { ROOST_STICKER_GALLERY: "off", ROOST_STICKER_GALLERY_MAX_PER_HOUR: "9" }),
    mode: "local",
    overrides: { stickerGallery: "auto", stickerMaxPerHour: 7, stickerMaxEntries: 8 },
  });
  assert.deepEqual(overridden.stickerGallery, { mode: "auto", maxPerHour: 7, maxEntries: 8 });
});

test("sticker gallery invalid env values are rejected with 002 without echoing values", () => {
  assertInvalidEnv("ROOST_STICKER_GALLERY", ["on", "true", " AUTO!", "", 123]);
  assertInvalidEnv("ROOST_STICKER_GALLERY_MAX_PER_HOUR", ["0", "-1", "1.5", "abc", ""]);
  assertInvalidEnv("ROOST_STICKER_GALLERY_MAX_ENTRIES", ["0", "-5", "1.5", "xyz", ""]);
});

test("runtime auto mounts stickers.gallery@1 with configured limits and disposes cleanly", async () => {
  await withTempDir(async (dataDir) => {
    const rt = await createRoostRuntime({
      env: baseEnv(dataDir, {
        ROOST_STICKER_GALLERY: "auto",
        ROOST_STICKER_GALLERY_MAX_PER_HOUR: "2",
        ROOST_STICKER_GALLERY_MAX_ENTRIES: "3",
      }),
      fetchImpl: async () => aiReply("ok"),
    });
    const service = rt.ctx.get(STICKER_GALLERY_SERVICE);
    try {
      assert.ok(service);
      const stats = await service.stats();
      assert.equal(stats.entries, 0);
      assert.equal(stats.maxPerHour, 2);
      assert.equal(stats.maxEntries, 3);
      assert.ok(rt.summary.modules.includes("sticker-gallery"));
      assert.ok(rt.status().fibers.includes("sticker-gallery"));
      assert.ok(rt.status().fibers.includes("filestore"));
      assert.equal(rt.status().fibers.indexOf("filestore") < rt.status().fibers.indexOf("sticker-gallery"), true);
    } finally {
      await Promise.all([rt.dispose(), rt.dispose()]);
      await rt.dispose();
    }
    assert.equal(rt.status().state, "disposed");
    assert.equal(rt.ctx.fibers.length, 0);
    await assert.rejects(service.list(), /gallery is closed/);
  });
});

test("044 attachment resolver stores inbound attachments through the runtime files.store@1 with usage", async () => {
  await withTempDir(async (dataDir) => {
    const png = makePng(64, 64);
    const rt = await createRoostRuntime({ env: baseEnv(dataDir), fetchImpl: async () => aiReply("ok") });
    const resolver = createAttachmentResolver({
      options: resolveAttachmentOptions({ mode: "auto", hostAllowlist: ["example.test"] }),
      fetchImpl: async () => new Response(png, { status: 200, headers: { "content-type": "image/png" } }),
      filesStore: () => rt.ctx.get(CONTRACTS.filesStore),
    });
    try {
      const content = await resolver.resolve({
        attachment: {
          kind: "image",
          contentType: "image/png",
          filename: "a.png",
          size: png.byteLength,
          url: "https://example.test/a.png",
        },
        messageId: "m-044",
      });
      assert.equal(content.status, "ok");
      assert.equal(content.kind, "image");
      assert.match(content.ref, /^fil_[0-9a-f]{32}$/);
      const store = rt.ctx.get(CONTRACTS.filesStore);
      const stat = await store.stat(content.ref);
      assert.equal(stat.kind, "inbound-attachment");
      assert.equal(stat.usageCount, 1);
      assert.equal(stat.meta.messageId, "m-044");
      assert.equal(stat.size, png.byteLength);
      const storeStats = await store.stats();
      assert.equal(storeStats.perKind["inbound-attachment"].count, 1);
      assert.ok(storeStats.usages >= 1);
    } finally {
      resolver.dispose();
      await rt.dispose();
    }
  });
});

test("runtime auto end-to-end: inbound message image is resolved, stored as sticker and listed in the gallery", async () => {
  await withTempDir(async (dataDir) => {
    const png = makePng(100, 100);
    const logs = [];
    const rt = await createRoostRuntime({
      env: baseEnv(dataDir, { ROOST_STICKER_GALLERY: "auto" }),
      fetchImpl: async () => aiReply("ok"),
      logger: (line) => logs.push(line),
    });
    const resolver = createAttachmentResolver({
      options: resolveAttachmentOptions({ mode: "auto", hostAllowlist: ["example.test"] }),
      fetchImpl: async () => new Response(png, { status: 200, headers: { "content-type": "image/png" } }),
      filesStore: () => rt.ctx.get(CONTRACTS.filesStore),
    });
    const removeResolver = rt.ctx.provide(CONTRACTS.attachmentResolve, resolver);
    try {
      rt.ctx.emit("message.received", {
        id: "m-rt-e2e",
        platform: "local",
        botId: "local-bot",
        channel: { id: "c-rt", type: "private" },
        sender: { id: "u-rt" },
        segments: [{ type: "text", text: "hello" }],
        timestamp: Date.now(),
        attachments: [{
          kind: "image",
          contentType: "image/png",
          filename: "rt.png",
          size: png.byteLength,
          url: "https://example.test/rt.png",
        }],
      });
      const gallery = rt.ctx.get(STICKER_GALLERY_SERVICE);
      await gallery.whenIdle();
      await rt.whenIdle();
      const list = await gallery.list();
      assert.equal(list.total, 1);
      const entry = list.entries[0];
      assert.equal(entry.filename, "rt.png");
      assert.equal(entry.width, 100);
      assert.equal(entry.height, 100);
      assert.equal(entry.source.messageId, "m-rt-e2e");
      assert.match(entry.source.senderId, /^h_[0-9a-f]{16}$/);
      const store = rt.ctx.get(CONTRACTS.filesStore);
      const stat = await store.stat(entry.ref);
      assert.equal(stat.kind, "sticker");
      assert.equal(stat.usageCount, 1);
      const storeStats = await store.stats();
      assert.equal(storeStats.perKind.sticker.count, 1);
      assert.ok(storeStats.perKind["inbound-attachment"].count >= 1);
      assert.ok(logs.join("\n").includes("[sticker-gallery] collected stg_"));
      assert.ok(!logs.join("\n").includes("data:image"));
    } finally {
      removeResolver();
      resolver.dispose();
      await rt.dispose();
    }
  });
});
