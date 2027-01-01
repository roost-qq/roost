// SPDX-License-Identifier: MPL-2.0
/** Offline fixtures and harness for @roost/sticker-gallery tests (temp dirs only). */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { createNodeHostRuntime, attachNodeFileBackend } from "@roost/host-node";
import { filesStoreModule } from "@roost/filestore";
import { STICKER_GALLERY_SERVICE, stickerGalleryModule } from "../src/index.ts";

function padTo(bytes, targetLength, fill = 0) {
  if (bytes.byteLength >= targetLength) return bytes;
  const out = new Uint8Array(targetLength);
  out.fill(fill);
  out.set(bytes, 0);
  return out;
}

function writeU16LE(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32BE(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function writeU24LE(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
}

export function makePng(width, height, targetLength = 5120) {
  const header = new Uint8Array(33);
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  writeU32BE(header, 8, 13);
  header.set([0x49, 0x48, 0x44, 0x52], 12);
  writeU32BE(header, 16, width);
  writeU32BE(header, 20, height);
  header[24] = 8;
  header[25] = 6;
  return padTo(header, targetLength, 0x01);
}

export function makeJpeg(width, height, targetLength = 5120) {
  const parts = [
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ];
  return padTo(Uint8Array.from(parts), targetLength, 0x02);
}

export function makeGif(width, height, targetLength = 5120) {
  const header = new Uint8Array(13);
  header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  writeU16LE(header, 6, width);
  writeU16LE(header, 8, height);
  return padTo(header, targetLength, 0x03);
}

export function makeWebp(width, height, targetLength = 5120) {
  const header = new Uint8Array(30);
  header.set([0x52, 0x49, 0x46, 0x46], 0);
  header.set([0x57, 0x45, 0x42, 0x50], 8);
  header.set([0x56, 0x50, 0x38, 0x58], 12);
  header.set([0x0a, 0x00, 0x00, 0x00], 16);
  header[20] = 0x10;
  writeU24LE(header, 24, width - 1);
  writeU24LE(header, 27, height - 1);
  return padTo(header, targetLength, 0x04);
}

export function makeWebpLossy(width, height, targetLength = 5120) {
  const header = new Uint8Array(30);
  header.set([0x52, 0x49, 0x46, 0x46], 0);
  header.set([0x57, 0x45, 0x42, 0x50], 8);
  header.set([0x56, 0x50, 0x38, 0x20], 12);
  header.set([0x9d, 0x01, 0x2a], 23);
  writeU16LE(header, 26, width);
  writeU16LE(header, 28, height);
  return padTo(header, targetLength, 0x05);
}

export function makeWebpLossless(width, height, targetLength = 5120) {
  const header = new Uint8Array(30);
  header.set([0x52, 0x49, 0x46, 0x46], 0);
  header.set([0x57, 0x45, 0x42, 0x50], 8);
  header.set([0x56, 0x50, 0x38, 0x4c], 12);
  header[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  header[21] = packed & 0xff;
  header[22] = (packed >>> 8) & 0xff;
  header[23] = (packed >>> 16) & 0xff;
  header[24] = (packed >>> 24) & 0xff;
  return padTo(header, targetLength, 0x06);
}

export function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

export function toDataUrl(mime, bytes) {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

export function imageContent({ bytes, mime = "image/png", declaredMime = mime }) {
  return { status: "ok", kind: "image", mimeType: declaredMime, dataUrl: toDataUrl(mime, bytes), bytes: bytes.byteLength };
}

export function makeAttachment(overrides = {}) {
  return {
    kind: "image",
    contentType: "image/png",
    filename: "sticker.png",
    size: 5120,
    url: "https://example.test/sticker.png",
    ...overrides,
  };
}

export function makeMessage({
  id = "m-1",
  platform = "local",
  botId = "local-bot",
  channel = { id: "scope-1", type: "group" },
  sender = { id: "user-1" },
  attachments = [makeAttachment()],
} = {}) {
  return {
    id,
    platform,
    botId,
    channel,
    sender,
    segments: [{ type: "text", text: "hello" }],
    timestamp: 1_700_000_000_000,
    attachments,
  };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function derivedScopeId(host, scopeId) {
  return `s_${host.sha256(`stk1\0scope\0${scopeId}`).toLowerCase().slice(0, 16)}`;
}

export function derivedSenderId(host, platform, botId, senderId) {
  return `h_${host.sha256(`stk1\0sender\0${platform}\0${botId}\0${senderId}`).toLowerCase().slice(0, 16)}`;
}

export async function createHarness(options = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "roost-sticker-"));
  const clock = { now: options.startNow ?? 1_700_000_000_000 };
  const hostRuntime = createNodeHostRuntime({ dataDir: dir });
  const baseHost = { ...hostRuntime.host, now: () => clock.now };
  const host = attachNodeFileBackend(baseHost);
  const ctx = createContext();
  ctx.provide(CONTRACTS.host, host);
  ctx.effect(() => () => hostRuntime.closeAll());
  const storeFiber = options.withStore === false || options.storeService !== undefined ? undefined : ctx.plugin(filesStoreModule, options.storeConfig ?? {});
  const fakeStore = options.storeService;
  let removeFakeStore;
  if (fakeStore !== undefined) removeFakeStore = ctx.provide(CONTRACTS.filesStore, fakeStore);
  const logger = options.logger ?? (() => {});
  const galleryConfig = { ...(options.galleryConfig ?? {}), logger };
  const galleryFiber = ctx.plugin(stickerGalleryModule, galleryConfig);
  if (storeFiber) await storeFiber.ready;
  await galleryFiber.ready;
  const service = ctx.get(STICKER_GALLERY_SERVICE);
  const store = options.storeService ?? (storeFiber ? ctx.get(CONTRACTS.filesStore) : undefined);
  const resolverState = { calls: 0, inputs: [] };
  let removeResolver;
  if (options.withResolver !== false) {
    const resolver = {
      async resolve(input) {
        resolverState.calls += 1;
        resolverState.inputs.push(input);
        return options.resolver ? options.resolver(input, resolverState.calls) : imageContent({ bytes: makePng(100, 100) });
      },
    };
    removeResolver = ctx.provide(CONTRACTS.attachmentResolve, resolver);
  }
  return {
    dir,
    ctx,
    host,
    clock,
    store,
    service,
    storeFiber,
    galleryFiber,
    resolverState,
    logger,
    removeResolver,
    emit(message) {
      ctx.emit("message.received", message);
    },
    async emitAndWait(message) {
      ctx.emit("message.received", message);
      await service.whenIdle();
    },
    async cleanup(cleanupOptions = {}) {
      try {
        await ctx.dispose();
      } finally {
        try {
          hostRuntime.closeAll();
        } catch {
          /* best-effort */
        }
        if (!cleanupOptions.keepDir) {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
        }
      }
    },
  };
}

export function expectRejects(promise, pattern) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof Error, "expected an Error");
    assert.match(error.message, pattern);
    return true;
  });
}

export function galleryDbExists(dir) {
  return existsSync(join(dir, "sticker-gallery", "gallery.sqlite"));
}
