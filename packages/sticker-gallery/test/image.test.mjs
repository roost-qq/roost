// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  base64DecodedLength,
  decodeBase64Strict,
  extractDataUrl,
  normalizeImageMime,
  parseStickerImage,
  readImageDimensions,
  resolveStickerGalleryConfig,
  sniffStickerFormat,
  STICKER_FORMATS,
  STICKER_MIME_TYPES,
} from "../src/index.ts";
import {
  bytesToBase64,
  makeGif,
  makeJpeg,
  makePng,
  makeWebp,
  makeWebpLossless,
  makeWebpLossy,
  toDataUrl,
} from "./helpers.mjs";

test("magic sniffing recognizes PNG/JPEG/GIF/WebP and rejects BMP, SVG and short payloads", () => {
  assert.equal(sniffStickerFormat(makePng(10, 10)), "png");
  assert.equal(sniffStickerFormat(makeJpeg(10, 10)), "jpeg");
  assert.equal(sniffStickerFormat(makeGif(10, 10)), "gif");
  assert.equal(sniffStickerFormat(makeWebp(10, 10)), "webp");
  assert.equal(sniffStickerFormat(Uint8Array.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), undefined);
  assert.equal(sniffStickerFormat(new TextEncoder().encode("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")), undefined);
  assert.equal(sniffStickerFormat(Uint8Array.from([0x89, 0x50, 0x4e])), undefined);
  assert.equal(sniffStickerFormat(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])), undefined);
});

test("dimension parsing reads PNG/JPEG/GIF and all three WebP chunk variants", () => {
  assert.deepEqual(readImageDimensions({ format: "png", bytes: makePng(240, 300) }), { width: 240, height: 300 });
  assert.deepEqual(readImageDimensions({ format: "jpeg", bytes: makeJpeg(640, 480) }), { width: 640, height: 480 });
  assert.deepEqual(readImageDimensions({ format: "gif", bytes: makeGif(128, 64) }), { width: 128, height: 64 });
  assert.deepEqual(readImageDimensions({ format: "webp", bytes: makeWebp(500, 400) }), { width: 500, height: 400 });
  assert.deepEqual(readImageDimensions({ format: "webp", bytes: makeWebpLossy(320, 200) }), { width: 320, height: 200 });
  assert.deepEqual(readImageDimensions({ format: "webp", bytes: makeWebpLossless(256, 256) }), { width: 256, height: 256 });
  const parsed = parseStickerImage(makeGif(32, 16));
  assert.deepEqual(parsed, { format: "gif", mimeType: "image/gif", width: 32, height: 16 });
});

test("truncated or malformed headers return undefined without throwing", () => {
  const png = makePng(100, 100, 40);
  assert.equal(readImageDimensions({ format: "png", bytes: png.subarray(0, 20) }), undefined);
  const badIhdr = Uint8Array.from(png);
  badIhdr.set([0x58, 0x58, 0x58, 0x58], 12);
  assert.equal(readImageDimensions({ format: "png", bytes: badIhdr }), undefined);
  const zeroPng = Uint8Array.from(png);
  zeroPng.set([0, 0, 0, 0], 16);
  assert.equal(readImageDimensions({ format: "png", bytes: zeroPng }), undefined);

  const jpeg = makeJpeg(100, 100, 60);
  assert.equal(readImageDimensions({ format: "jpeg", bytes: jpeg.subarray(0, 24) }), undefined);
  const badSegment = Uint8Array.from(jpeg);
  badSegment[22] = 0xff;
  badSegment[23] = 0xff;
  assert.equal(readImageDimensions({ format: "jpeg", bytes: badSegment }), undefined);
  assert.equal(readImageDimensions({ format: "jpeg", bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 1]) }), undefined);

  assert.equal(readImageDimensions({ format: "gif", bytes: makeGif(10, 10, 10).subarray(0, 8) }), undefined);
  assert.equal(readImageDimensions({ format: "gif", bytes: Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0]) }), undefined);

  const webp = makeWebp(100, 100, 40);
  assert.equal(readImageDimensions({ format: "webp", bytes: webp.subarray(0, 26) }), undefined);
  const badChunk = Uint8Array.from(webp);
  badChunk.set([0x56, 0x50, 0x38, 0x20], 12);
  badChunk.set([0, 0, 0], 23);
  assert.equal(readImageDimensions({ format: "webp", bytes: badChunk }), undefined);
  assert.equal(readImageDimensions({ format: "webp", bytes: makeWebpLossless(10, 10, 25).subarray(0, 22) }), undefined);
  assert.equal(readImageDimensions({ format: "bmp", bytes: png }), undefined);
  assert.equal(readImageDimensions({ format: "png", bytes: null }), undefined);
});

test("base64 decoding is strict and bounded; data URL parsing rejects non-canonical forms", () => {
  const bytes = makePng(12, 12, 64);
  const encoded = bytesToBase64(bytes);
  assert.equal(base64DecodedLength({ base64: encoded }), bytes.byteLength);
  assert.deepEqual(decodeBase64Strict({ base64: encoded, maxBytes: bytes.byteLength }), bytes);
  assert.equal(decodeBase64Strict({ base64: encoded, maxBytes: bytes.byteLength - 1 }), undefined);
  assert.equal(decodeBase64Strict({ base64: "abc", maxBytes: 100 }), undefined);
  assert.equal(decodeBase64Strict({ base64: "ab=c", maxBytes: 100 }), undefined);
  assert.equal(decodeBase64Strict({ base64: "!!!!", maxBytes: 100 }), undefined);
  assert.equal(decodeBase64Strict({ base64: "AA==", maxBytes: 10 })?.byteLength, 1);
  assert.equal(decodeBase64Strict({ base64: "AAA=", maxBytes: 10 })?.byteLength, 2);
  assert.equal(decodeBase64Strict({ base64: "", maxBytes: 10 }), undefined);

  assert.deepEqual(extractDataUrl(toDataUrl("image/png", bytes)), { mime: "image/png", base64: encoded });
  assert.equal(extractDataUrl(`data:image/png;base64,${encoded}\n`), undefined);
  assert.equal(extractDataUrl("data:image/png,plain"), undefined);
  assert.equal(extractDataUrl("https://example.test/a.png"), undefined);
  assert.equal(extractDataUrl(null), undefined);
  assert.equal(normalizeImageMime("IMAGE/JPG"), "image/jpeg");
  assert.equal(normalizeImageMime(""), undefined);
});

test("config defaults match the dsh-roost / aurabot consensus and overrides validate", () => {
  const defaults = resolveStickerGalleryConfig(undefined);
  assert.equal(defaults.mode, "auto");
  assert.deepEqual(defaults.thresholds.allowedFormats, [...STICKER_FORMATS]);
  assert.equal(defaults.thresholds.minBytes, 5 * 1024);
  assert.equal(defaults.thresholds.maxBytes, 1024 * 1024);
  assert.equal(defaults.thresholds.maxEdge, 1024);
  assert.equal(defaults.thresholds.minRatio, 0.75);
  assert.equal(defaults.thresholds.maxRatio, 1.8);
  assert.deepEqual(defaults.limits, { maxPerHour: 30, maxEntries: 500, maxTotalBytes: 50 * 1024 * 1024 });
  assert.deepEqual(defaults.sources, { groups: true, private: true, collectWho: "all", owners: [] });
  assert.deepEqual(defaults.privacy, { hashSenderId: true, includeMessageId: true, includeFilename: true });
  assert.equal(defaults.resolveTimeoutMs, 15000);
  assert.deepEqual(Object.values(STICKER_MIME_TYPES), ["image/png", "image/jpeg", "image/gif", "image/webp"]);

  const custom = resolveStickerGalleryConfig({
    mode: "off",
    dbFile: "custom/gallery.sqlite",
    thresholds: { allowedFormats: ["png", "png", "gif"], minBytes: 100, maxBytes: 200, maxEdge: 64, minRatio: 0.5, maxRatio: 2 },
    limits: { maxPerHour: 1, maxEntries: 2, maxTotalBytes: 3 },
    sources: { groups: false, collectWho: "owner", owners: ["local:u1"] },
    privacy: { hashSenderId: false, includeMessageId: false, includeFilename: false },
    resolveTimeoutMs: 50,
  });
  assert.equal(custom.mode, "off");
  assert.deepEqual(custom.thresholds.allowedFormats, ["png", "gif"]);
  assert.equal(custom.limits.maxEntries, 2);
  assert.equal(custom.sources.collectWho, "owner");
  assert.equal(custom.privacy.hashSenderId, false);

  const badConfigs = [
    "nope",
    { mode: "on" },
    { dbFile: "  " },
    { dbFile: "a\nb" },
    { thresholds: { allowedFormats: [] } },
    { thresholds: { allowedFormats: ["bmp"] } },
    { thresholds: { minBytes: -1 } },
    { thresholds: { maxBytes: 10, minBytes: 20 } },
    { thresholds: { maxBytes: 64 * 1024 * 1024 } },
    { thresholds: { maxEdge: 0 } },
    { thresholds: { minRatio: 0 } },
    { thresholds: { minRatio: 2, maxRatio: 1 } },
    { limits: { maxPerHour: 0 } },
    { limits: { maxEntries: 1.5 } },
    { limits: { maxTotalBytes: -5 } },
    { sources: { groups: "yes" } },
    { sources: { collectWho: "friends" } },
    { sources: { owners: "local:u1" } },
    { sources: { owners: [""] } },
    { privacy: { hashSenderId: 1 } },
    { resolveTimeoutMs: 0 },
    { logger: "log" },
  ];
  for (const config of badConfigs) {
    assert.throws(() => resolveStickerGalleryConfig(config), /sticker-gallery: /, JSON.stringify(config));
  }
});
