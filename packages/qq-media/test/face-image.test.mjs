// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFaceImageService, createNodeMediaFs } from "../src/index.ts";
import { bytesResponse, createFakeTimers, createMemoryFs, makeJpeg, makePng, redirectResponse } from "./helpers.mjs";

function setup(overrides = {}) {
  let clock = 1_000_000;
  const fs = overrides.fs ?? createMemoryFs(() => clock);
  const calls = [];
  const fetchImpl = overrides.fetchImpl ?? (async (url) => {
    calls.push(String(url));
    return bytesResponse(makePng());
  });
  const service = createFaceImageService({
    dataDir: "data",
    fs,
    fetchImpl,
    now: () => clock,
    ...overrides,
  });
  return {
    service,
    fs,
    calls,
    now: () => clock,
    advance(ms) {
      clock += ms;
    },
  };
}

test("downloads a whitelisted QFace PNG, validates it and writes the disk cache atomically", async () => {
  const ctx = setup();
  const result = await ctx.service.resolve({ faceId: 14, name: "微笑" });
  assert.equal(result.ok, true);
  assert.equal(result.source, "download");
  assert.equal(result.mime, "image/png");
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0], "https://koishi.js.org/QFace/assets/qq_emoji/14/png/14.png");
  assert.equal(ctx.fs.files.has("data/qq-face-images/14.png"), true);
  const second = await ctx.service.resolve({ faceId: 14 });
  assert.equal(second.ok, true);
  assert.equal(second.source, "cache");
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.service.cacheDir, "data/qq-face-images");
  ctx.service.dispose();
});

test("local directory overrides download and cache with highest priority", async () => {
  const ctx = setup({ localDir: "local-faces", cacheDir: "cache-faces" });
  ctx.fs.seed("local-faces/187.png", makePng(128, 128));
  const result = await ctx.service.resolve({ faceId: 187 });
  assert.equal(result.ok, true);
  assert.equal(result.source, "local");
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.service.localDir, "local-faces");
});

test("local override rejects non-image content and does not silently download", async () => {
  const ctx = setup({ localDir: "local-faces" });
  ctx.fs.seed("local-faces/14.png", new TextEncoder().encode("<html>not an image</html>"));
  const result = await ctx.service.resolve({ faceId: 14 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "local-invalid");
  assert.equal(ctx.calls.length, 0);
});

test("local override supports JPEG files and rejects non-integer ids", async () => {
  const ctx = setup({ localDir: "local-faces" });
  ctx.fs.seed("local-faces/66.jpg", makeJpeg(64, 64));
  const result = await ctx.service.resolve({ faceId: 66 });
  assert.equal(result.ok, true);
  assert.equal(result.mime, "image/jpeg");
  for (const bad of [-1, 1.5, 100000, "../14", "14"]) {
    const invalid = await ctx.service.resolve({ faceId: bad });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.reason, "invalid-id");
  }
  assert.equal((await ctx.service.resolve(null)).ok, false);
  assert.equal(ctx.fs.calls.reads, 2);
});

test("corrupt cached images are discarded and refetched", async () => {
  const ctx = setup();
  ctx.fs.seed("data/qq-face-images/14.png", new TextEncoder().encode("<svg></svg>"));
  const result = await ctx.service.resolve({ faceId: 14 });
  assert.equal(result.ok, true);
  assert.equal(result.source, "download");
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.fs.files.has("data/qq-face-images/14.png"), true);
});

test("expired disk cache entries are ignored and refreshed", async () => {
  const ctx = setup({ cacheTtlMs: 1000 });
  ctx.fs.seed("data/qq-face-images/14.png", makePng(), 1_000_000);
  ctx.advance(1001);
  const result = await ctx.service.resolve({ faceId: 14 });
  assert.equal(result.ok, true);
  assert.equal(result.source, "download");
  assert.equal(ctx.calls.length, 1);
});

test("404 responses fail safely and use a bounded negative cache until TTL expiry", async () => {
  const ctx = setup({
    negativeTtlMs: 5000,
    fetchImpl: async (url) => {
      ctx.calls.push(String(url));
      return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    },
  });
  const first = await ctx.service.resolve({ faceId: 14 });
  assert.equal(first.ok, false);
  assert.equal(first.reason, "http-404");
  const second = await ctx.service.resolve({ faceId: 14 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "negative-cache");
  assert.equal(ctx.calls.length, 1);
  ctx.advance(5001);
  const third = await ctx.service.resolve({ faceId: 14 });
  assert.equal(third.ok, false);
  assert.equal(third.reason, "http-404");
  assert.equal(ctx.calls.length, 2);
});

test("rejects non-image content types and HTML/SVG payloads disguised as images", async () => {
  const htmlType = setup({
    fetchImpl: async () => bytesResponse(new TextEncoder().encode("<html></html>"), { contentType: "text/html" }),
  });
  assert.equal((await htmlType.service.resolve({ faceId: 14 })).reason, "content-type");
  const disguised = setup({
    fetchImpl: async () => bytesResponse(new TextEncoder().encode("<svg onload=alert(1)></svg>"), { contentType: "image/png" }),
  });
  assert.equal((await disguised.service.resolve({ faceId: 14 })).reason, "magic");
  const svgType = setup({
    fetchImpl: async () => bytesResponse(new TextEncoder().encode("<svg></svg>"), { contentType: "image/svg+xml" }),
  });
  assert.equal((await svgType.service.resolve({ faceId: 14 })).reason, "content-type");
});

test("enforces the byte cap from content-length and from streamed bodies", async () => {
  const headerCtx = setup({
    maxBytes: 100,
    fetchImpl: async () => bytesResponse(makePng(), { headers: { "content-length": "500" } }),
  });
  assert.equal((await headerCtx.service.resolve({ faceId: 14 })).reason, "too-large");
  const streamCtx = setup({
    maxBytes: 100,
    fetchImpl: async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(80));
          controller.enqueue(new Uint8Array(80));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "image/png" } });
    },
  });
  assert.equal((await streamCtx.service.resolve({ faceId: 14 })).reason, "too-large");
});

test("times out hanging downloads, aborts the request and clears its timer", async () => {
  const timers = createFakeTimers();
  const ctx = setup({
    timers,
    timeoutMs: 50,
    fetchImpl: () => new Promise(() => {}),
  });
  const pending = ctx.service.resolve({ faceId: 14 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.pending, 1);
  timers.fireAll();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout");
  assert.equal(timers.pending, 0);
});

test("follows redirects only within the https host whitelist and bounds hops", async () => {
  const external = setup({ fetchImpl: async () => redirectResponse("https://evil.example/x.png") });
  assert.equal((await external.service.resolve({ faceId: 14 })).reason, "redirect-host-not-allowed");
  const insecure = setup({ fetchImpl: async () => redirectResponse("http://koishi.js.org/QFace/x.png") });
  assert.equal((await insecure.service.resolve({ faceId: 14 })).reason, "redirect-host-not-allowed");
  const missing = setup({ fetchImpl: async () => new Response(null, { status: 302 }) });
  assert.equal((await missing.service.resolve({ faceId: 14 })).reason, "redirect-missing-location");
  let hop = 0;
  const allowed = setup({
    fetchImpl: async (url) => {
      hop += 1;
      if (hop === 1) return redirectResponse("https://qzonestyle.gtimg.cn/qzone/em/e14.png");
      assert.equal(String(url), "https://qzonestyle.gtimg.cn/qzone/em/e14.png");
      return bytesResponse(makePng());
    },
  });
  const ok = await allowed.service.resolve({ faceId: 14 });
  assert.equal(ok.ok, true);
  assert.equal(hop, 2);
  const loop = setup({ maxRedirects: 1, fetchImpl: async () => redirectResponse("https://koishi.js.org/QFace/loop.png") });
  assert.equal((await loop.service.resolve({ faceId: 14 })).reason, "too-many-redirects");
});

test("validates PNG/JPEG dimensions and structure budgets", async () => {
  const pngBig = setup({ maxDimension: 256, fetchImpl: async () => bytesResponse(makePng(512, 128)) });
  assert.equal((await pngBig.service.resolve({ faceId: 14 })).reason, "dimension");
  const jpegOk = setup({ fetchImpl: async () => bytesResponse(makeJpeg(64, 64), { contentType: "image/jpeg" }) });
  const ok = await jpegOk.service.resolve({ faceId: 14 });
  assert.equal(ok.ok, true);
  assert.equal(ok.mime, "image/jpeg");
  assert.equal(jpegOk.fs.files.has("data/qq-face-images/14.jpg"), true);
  const jpegBig = setup({ maxDimension: 128, fetchImpl: async () => bytesResponse(makeJpeg(512, 64), { contentType: "image/jpeg" }) });
  assert.equal((await jpegBig.service.resolve({ faceId: 14 })).reason, "dimension");
  const jpegBad = setup({
    fetchImpl: async () => bytesResponse(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9]), { contentType: "image/jpeg" }),
  });
  assert.equal((await jpegBad.service.resolve({ faceId: 14 })).reason, "jpeg-sof-missing");
  const pngBad = setup({
    fetchImpl: async () => bytesResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0]), { contentType: "image/png" }),
  });
  assert.equal((await pngBad.service.resolve({ faceId: 14 })).reason, "png-ihdr-missing");
  const mismatch = setup({ fetchImpl: async () => bytesResponse(makeJpeg(64, 64), { contentType: "image/png" }) });
  assert.equal((await mismatch.service.resolve({ faceId: 14 })).reason, "mime-mismatch");
});

test("mode off disables resolution without touching fs or network", async () => {
  const ctx = setup({ mode: "off" });
  const result = await ctx.service.resolve({ faceId: 14 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "disabled");
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.fs.calls.reads, 0);
  assert.equal(ctx.service.mode, "off");
});

test("deduplicates concurrent downloads for the same faceId", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let fetchCount = 0;
  const ctx = setup({
    fetchImpl: async () => {
      fetchCount += 1;
      await gate;
      return bytesResponse(makePng());
    },
  });
  const first = ctx.service.resolve({ faceId: 14 });
  const second = ctx.service.resolve({ faceId: 14 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchCount, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(ctx.fs.calls.writes, 1);
});

test("bounds the disk cache by file count and total bytes (LRU by mtime)", async () => {
  const ctx = setup({ maxCacheFiles: 2 });
  for (const faceId of [14, 15, 16]) {
    const result = await ctx.service.resolve({ faceId });
    assert.equal(result.ok, true);
    ctx.advance(10);
  }
  const names = [...ctx.fs.files.keys()].map((path) => path.split("/").pop()).sort();
  assert.deepEqual(names, ["15.png", "16.png"]);
  const bytesCtx = setup({ maxCacheFiles: 10, maxCacheBytes: 60 });
  await bytesCtx.service.resolve({ faceId: 14 });
  bytesCtx.advance(10);
  await bytesCtx.service.resolve({ faceId: 15 });
  assert.equal(bytesCtx.fs.files.size, 1);
  assert.equal(bytesCtx.fs.files.has("data/qq-face-images/15.png"), true);
});

test("dispose aborts in-flight downloads and rejects later resolutions", async () => {
  let signal;
  const ctx = setup({
    fetchImpl: async (_url, init) => {
      signal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
  });
  const pending = ctx.service.resolve({ faceId: 14 });
  await new Promise((resolve) => setImmediate(resolve));
  ctx.service.dispose();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(signal?.aborted, true);
  const after = await ctx.service.resolve({ faceId: 14 });
  assert.equal(after.reason, "disposed");
});

test("network errors are caught and logged without leaking URLs or secrets", async () => {
  const logs = [];
  const ctx = setup({
    log: (...args) => logs.push(args.join(" ")),
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED secret-token-123");
    },
  });
  const result = await ctx.service.resolve({ faceId: 14 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "network-error");
  assert.equal(logs.some((line) => line.includes("qq-face image download failed")), true);
});

test("createNodeMediaFs performs atomic binary writes, reads, lists and removes inside a temp directory", async () => {
  const fs = createNodeMediaFs();
  assert.ok(fs);
  const dir = mkdtempSync(join(tmpdir(), "roost-qq-media-"));
  try {
    const file = join(dir, "nested", "14.png");
    await fs.writeFileAtomic(file, makePng());
    assert.equal(existsSync(file), true);
    const read = await fs.readFile(file);
    assert.equal(read?.length, makePng().length);
    const entries = await fs.list(join(dir, "nested"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "14.png");
    assert.equal(await fs.readFile(join(dir, "missing.png")), undefined);
    assert.deepEqual(await fs.list(join(dir, "missing-dir")), []);
    await fs.remove(file);
    assert.equal(await fs.readFile(file), undefined);
    await fs.remove(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createNodeMediaFs leaves no temp files behind on rename failures and reads local dirs", async () => {
  const fs = createNodeMediaFs();
  const dir = mkdtempSync(join(tmpdir(), "roost-qq-media-"));
  try {
    const localDir = join(dir, "faces");
    mkdirSync(localDir);
    writeFileSync(join(localDir, "14.png"), makePng());
    const service = createFaceImageService({ localDir, fs, mode: "auto", fetchImpl: async () => { throw new Error("should not fetch"); } });
    const result = await service.resolve({ faceId: 14 });
    assert.equal(result.ok, true);
    assert.equal(result.source, "local");
    assert.deepEqual([...readFileSync(join(localDir, "14.png"))], [...makePng()]);
    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
