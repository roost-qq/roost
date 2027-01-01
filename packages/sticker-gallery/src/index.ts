// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/sticker-gallery — optional sticker gallery module. Subscribes to
 * inbound `message.received` events, resolves image attachments through
 * `attachments.resolve@1`, stores accepted stickers in `files.store@1`
 * (kind `"sticker"`, retained with refKind `"sticker-gallery"`) and provides
 * the `stickers.gallery@1` read/remove/stats service. Pure L1 module: no
 * `node:*` imports and no third-party dependencies.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import { CONTRACTS, type HostApi, type HostDatabase } from "@roost/sdk";
import { resolveStickerGalleryConfig } from "./config.js";
import { createStickerCollector, type StickerCollector } from "./collector.js";
import { createGalleryIndex, createSerialQueue, ensureStickerGallerySchema } from "./db.js";
import { createStickerGalleryService, type StickerGalleryServiceHandle } from "./service.js";
import {
  STICKER_GALLERY_MODULE_NAME,
  STICKER_GALLERY_SERVICE,
  type ResolvedStickerGalleryConfig,
  type StickerGalleryConfig,
  type StickerGalleryService,
} from "./types.js";

export * from "./types.js";
export {
  DEFAULT_STICKER_DB_FILE,
  DEFAULT_STICKER_LIMITS,
  DEFAULT_STICKER_PRIVACY,
  DEFAULT_STICKER_RESOLVE_TIMEOUT_MS,
  DEFAULT_STICKER_SOURCES,
  DEFAULT_STICKER_THRESHOLDS,
  resolveStickerGalleryConfig,
} from "./config.js";
export {
  base64DecodedLength,
  decodeBase64Strict,
  extractDataUrl,
  normalizeImageMime,
  parseStickerImage,
  readImageDimensions,
  sniffStickerFormat,
} from "./image.js";
export { STICKER_LIST_DEFAULT_LIMIT, STICKER_LIST_MAX_LIMIT } from "./service.js";

const CORRUPTION_PATTERN = /not a database|corrupt|malformed/i;

function wrapOpenError(file: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("sticker-gallery:")) return error instanceof Error ? error : new Error(message);
  if (CORRUPTION_PATTERN.test(message)) {
    return new Error(`sticker-gallery: gallery index "${file}" is corrupt or unreadable`);
  }
  return new Error(`sticker-gallery: failed to open gallery index "${file}"`);
}

function closeQuietly(db: HostDatabase | undefined): void {
  if (db === undefined) return;
  try { db.close(); } catch { /* best-effort cleanup */ }
}

function openGalleryIndex(host: HostApi, config: ResolvedStickerGalleryConfig): HostDatabase {
  let db: HostDatabase | undefined;
  try {
    db = host.sql.open(config.dbFile);
    ensureStickerGallerySchema(db);
    return db;
  } catch (error) {
    closeQuietly(db);
    throw wrapOpenError(config.dbFile, error);
  }
}

function assertServiceAvailable(ctx: Context): void {
  if (ctx.has(STICKER_GALLERY_SERVICE)) {
    throw new Error(`sticker-gallery: ${STICKER_GALLERY_SERVICE} service is already registered`);
  }
}

function provideService(ctx: Context, service: StickerGalleryService, db: HostDatabase): () => void {
  try {
    return ctx.provide(STICKER_GALLERY_SERVICE, service);
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

interface CleanupInput {
  off: () => void;
  collector: StickerCollector;
  handle: StickerGalleryServiceHandle;
  db: HostDatabase;
  removeService: () => void;
}

function createCleanup(input: CleanupInput): () => Promise<void> {
  let disposed = false;
  return async () => {
    if (disposed) return;
    disposed = true;
    input.off();
    try {
      await input.collector.dispose();
    } finally {
      input.handle.close();
      closeQuietly(input.db);
      input.removeService();
    }
  };
}

/** Kernel module providing `stickers.gallery@1` when enabled. */
export const stickerGalleryModule: ModuleDefinition<StickerGalleryConfig> = {
  name: STICKER_GALLERY_MODULE_NAME,
  inject: [CONTRACTS.host],
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    const host = ctx.get<HostApi>(CONTRACTS.host);
    if (!host) throw new Error(`sticker-gallery: missing ${CONTRACTS.host} service`);
    const resolved = resolveStickerGalleryConfig(config);
    if (resolved.mode === "off") return () => {};
    assertServiceAvailable(ctx);
    const db = openGalleryIndex(host, resolved);
    const index = createGalleryIndex(db);
    const runExclusive = createSerialQueue();
    const collector = createStickerCollector({ ctx, host, config: resolved, index, runExclusive });
    const handle = createStickerGalleryService({ ctx, host, config: resolved, index, collector, runExclusive });
    const removeService = provideService(ctx, handle.service, db);
    const off = ctx.on("message.received", (raw) => collector.handleMessage(raw));
    return createCleanup({ off, collector, handle, db, removeService });
  },
};
