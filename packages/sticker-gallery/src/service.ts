// SPDX-License-Identifier: MPL-2.0
/**
 * `stickers.gallery@1` implementation: bounded listing, verified byte reads
 * through `files.store@1`, usage-releasing removal, privacy clear and stats.
 * The service is bound to one module instance (no global singleton) and
 * becomes unusable after module disposal.
 */
import type { Context } from "@roost/kernel";
import {
  CONTRACTS,
  isFileRef,
  type FileRef,
  type FilesStoreService,
  type HostApi,
} from "@roost/sdk";
import type { GalleryFilter, GalleryIndex } from "./db.js";
import type { StickerCollector } from "./collector.js";
import { deriveScopeId, deriveSenderId } from "./privacy.js";
import type {
  ResolvedStickerGalleryConfig,
  StickerClearOptions,
  StickerClearResult,
  StickerEntry,
  StickerGalleryService,
  StickerGalleryStats,
  StickerGetOptions,
  StickerGetResult,
  StickerListOptions,
  StickerListResult,
  StickerRemoveResult,
  StickerSourceFilter,
} from "./types.js";
export const STICKER_LIST_DEFAULT_LIMIT = 50;
export const STICKER_LIST_MAX_LIMIT = 200;
export interface StickerGalleryServiceDeps {
  ctx: Context;
  host: HostApi;
  config: ResolvedStickerGalleryConfig;
  index: GalleryIndex;
  collector: StickerCollector;
  runExclusive: <T>(task: () => Promise<T>) => Promise<T>;
}
export interface StickerGalleryServiceHandle {
  service: StickerGalleryService;
  close(): void;
}
function fail(detail: string): never {
  throw new Error(`sticker-gallery: ${detail}`);
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype) return true;
  return proto === null;
}
function assertPlainOptions(raw: unknown, label: string): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  return raw;
}
function boundedInt(value: unknown, label: string, min: number, max: number): number {
  const message = `${label} must be an integer between ${min} and ${max}`;
  if (typeof value !== "number") fail(message);
  if (!Number.isSafeInteger(value)) fail(message);
  if (value < min) fail(message);
  if (value > max) fail(message);
  return value;
}
function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(`${label} must be a non-empty string`);
  if (value.trim().length === 0) fail(`${label} must be a non-empty string`);
  if (value.length > 256) fail(`${label} must be a non-empty string`);
  return value;
}
function parseSourceFilter(value: unknown, label: string): StickerSourceFilter {
  const input = assertPlainOptions(value, label);
  const out: StickerSourceFilter = {};
  const platform = optionalString(input.platform, `${label}.platform`);
  const botId = optionalString(input.botId, `${label}.botId`);
  const scopeId = optionalString(input.scopeId, `${label}.scopeId`);
  const senderId = optionalString(input.senderId, `${label}.senderId`);
  if (platform !== undefined) out.platform = platform;
  if (botId !== undefined) out.botId = botId;
  if (scopeId !== undefined) out.scopeId = scopeId;
  if (senderId !== undefined) out.senderId = senderId;
  return out;
}
const SCOPE_TOKEN_RE = /^s_[0-9a-f]{16}$/;
const SENDER_TOKEN_RE = /^h_[0-9a-f]{16}$/;
function scopeToken(host: HostApi, value: string): string {
  return SCOPE_TOKEN_RE.test(value) ? value : deriveScopeId(host, value);
}
function senderToken(host: HostApi, config: ResolvedStickerGalleryConfig, source: StickerSourceFilter, value: string): string {
  if (!config.privacy.hashSenderId) return value;
  if (SENDER_TOKEN_RE.test(value)) return value;
  if (source.platform === undefined || source.botId === undefined) {
    fail("senderId filter requires platform and botId");
  }
  return deriveSenderId(host, source.platform, source.botId, value);
}
function filterFromSource(host: HostApi, config: ResolvedStickerGalleryConfig, source: StickerSourceFilter): GalleryFilter {
  const filter: GalleryFilter = {};
  if (source.platform !== undefined) filter.platform = source.platform;
  if (source.botId !== undefined) filter.botId = source.botId;
  if (source.scopeId !== undefined) filter.scopeId = scopeToken(host, source.scopeId);
  if (source.senderId !== undefined) filter.senderId = senderToken(host, config, source, source.senderId);
  return filter;
}
function hasFilter(source: StickerSourceFilter): boolean {
  if (source.platform !== undefined) return true;
  if (source.botId !== undefined) return true;
  if (source.scopeId !== undefined) return true;
  return source.senderId !== undefined;
}
function parseListLimit(value: unknown): number {
  if (value === undefined) return STICKER_LIST_DEFAULT_LIMIT;
  return boundedInt(value, "limit", 1, STICKER_LIST_MAX_LIMIT);
}
function parseListOffset(value: unknown): number {
  if (value === undefined) return 0;
  return boundedInt(value, "offset", 0, Number.MAX_SAFE_INTEGER);
}
function parseListSince(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return boundedInt(value, "since", 0, Number.MAX_SAFE_INTEGER);
}
function parseListOptions(host: HostApi, config: ResolvedStickerGalleryConfig, raw: unknown): { limit: number; offset: number; filter: GalleryFilter } {
  const input = assertPlainOptions(raw, "list options") as StickerListOptions & Record<string, unknown>;
  const filter = filterFromSource(host, config, parseSourceFilter(input.source, "source"));
  const since = parseListSince(input.since);
  const category = optionalString(input.category, "category");
  const tag = optionalString(input.tag, "tag");
  if (since !== undefined) filter.since = since;
  if (category !== undefined) filter.category = category;
  if (tag !== undefined) filter.tag = tag;
  return { limit: parseListLimit(input.limit), offset: parseListOffset(input.offset), filter };
}
function parseWithBytes(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean") fail("withBytes must be a boolean");
  return value;
}
function parseGetOptions(raw: unknown): { withBytes: boolean; maxBytes?: number } {
  const input = assertPlainOptions(raw, "get options") as StickerGetOptions & Record<string, unknown>;
  const withBytes = parseWithBytes(input.withBytes);
  const maxBytes = input.maxBytes === undefined ? undefined : boundedInt(input.maxBytes, "maxBytes", 1, 64 * 1024 * 1024);
  return { withBytes, ...(maxBytes === undefined ? {} : { maxBytes }) };
}
function parseAllFlag(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") fail("all must be a boolean");
  return value;
}
function mergeClearSource(input: Record<string, unknown>): StickerSourceFilter {
  const source = parseSourceFilter(input.source, "source");
  const topScope = optionalString(input.scopeId, "scopeId");
  if (topScope !== undefined) source.scopeId = topScope;
  return source;
}
function parseClearFilter(host: HostApi, config: ResolvedStickerGalleryConfig, raw: unknown): GalleryFilter {
  const input = assertPlainOptions(raw, "clear options");
  if (parseAllFlag(input.all)) return {};
  const source = mergeClearSource(input);
  if (!hasFilter(source)) fail("clear requires all: true or a source filter");
  return filterFromSource(host, config, source);
}
function isGalleryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.startsWith("sticker-gallery:");
}
export function createStickerGalleryService(deps: StickerGalleryServiceDeps): StickerGalleryServiceHandle {
  const { ctx, host, config, index, collector, runExclusive } = deps;
  let closed = false;
  function assertOpen(): void {
    if (closed) fail("gallery is closed");
  }
  function wrapDb<T>(operation: () => T, detail: string): T {
    try {
      return operation();
    } catch (error) {
      if (isGalleryError(error)) throw error;
      fail(detail);
    }
  }
  function requireRef(ref: unknown): FileRef {
    if (!isFileRef(ref)) fail("invalid file reference");
    return ref;
  }
  function requireStore(): FilesStoreService {
    const store = ctx.get<FilesStoreService>(CONTRACTS.filesStore);
    if (store === undefined) fail("files.store@1 is unavailable");
    return store;
  }
  function readEntry(ref: FileRef): StickerEntry | undefined {
    return wrapDb(() => index.getByRef(ref), "failed to read gallery index");
  }
  async function releaseEntry(store: FilesStoreService, entry: StickerEntry): Promise<void> {
    try {
      await store.release({ ref: entry.ref, refKind: "sticker-gallery", refId: entry.id });
    } catch {
      fail("failed to release sticker usage");
    }
  }
  async function removeOne(store: FilesStoreService, entry: StickerEntry): Promise<void> {
    await releaseEntry(store, entry);
    try {
      index.deleteById(entry.id);
    } catch {
      fail("failed to remove gallery entry");
    }
  }
  async function readStickerBytes(store: FilesStoreService, ref: FileRef, input: { maxBytes?: number; entry: StickerEntry }): Promise<Uint8Array> {
    try {
      const result = await store.getBytes(ref, { maxBytes: input.maxBytes ?? input.entry.size });
      return result.bytes;
    } catch {
      fail("sticker content is unavailable");
    }
  }
  function assertStickerBytes(entry: StickerEntry, bytes: Uint8Array): void {
    if (!(bytes instanceof Uint8Array)) fail("sticker content integrity check failed");
    if (bytes.byteLength !== entry.size) fail("sticker content integrity check failed");
    if (host.sha256(bytes) !== entry.sha256) fail("sticker content integrity check failed");
  }
  async function removeByRef(ref: FileRef): Promise<StickerRemoveResult> {
    assertOpen();
    const entry = readEntry(ref);
    if (entry === undefined) return { removed: false };
    const store = requireStore();
    await removeOne(store, entry);
    return { removed: true };
  }
  async function clearLocked(filter: GalleryFilter): Promise<StickerClearResult> {
    assertOpen();
    const entries = wrapDb(() => index.listForClear(filter), "failed to read gallery index");
    if (entries.length === 0) return { removed: 0 };
    const store = requireStore();
    for (const entry of entries) await removeOne(store, entry);
    return { removed: entries.length };
  }
  const service: StickerGalleryService = {
    async list(options?: StickerListOptions): Promise<StickerListResult> {
      assertOpen();
      const parsed = parseListOptions(host, config, options);
      const result = wrapDb(() => index.list(parsed.filter, parsed.limit, parsed.offset), "failed to list gallery entries");
      return { entries: result.entries, total: result.total, limit: parsed.limit, offset: parsed.offset };
    },
    async get(ref: FileRef, options?: StickerGetOptions): Promise<StickerGetResult> {
      assertOpen();
      const checkedRef = requireRef(ref);
      const parsed = parseGetOptions(options);
      const entry = readEntry(checkedRef);
      if (entry === undefined) fail("sticker not found");
      if (!parsed.withBytes) return { entry, contentType: entry.contentType };
      const store = requireStore();
      const bytes = await readStickerBytes(store, checkedRef, { maxBytes: parsed.maxBytes, entry });
      assertStickerBytes(entry, bytes);
      return { entry, bytes, contentType: entry.contentType };
    },
    async remove(ref: FileRef): Promise<StickerRemoveResult> {
      assertOpen();
      const checkedRef = requireRef(ref);
      return runExclusive(() => removeByRef(checkedRef));
    },
    async clear(options?: StickerClearOptions): Promise<StickerClearResult> {
      assertOpen();
      const filter = parseClearFilter(host, config, options);
      return runExclusive(() => clearLocked(filter));
    },
    async stats(): Promise<StickerGalleryStats> {
      assertOpen();
      const totals = wrapDb(() => index.totals(), "failed to read gallery index");
      return {
        entries: totals.entries,
        bytes: totals.bytes,
        maxEntries: config.limits.maxEntries,
        maxTotalBytes: config.limits.maxTotalBytes,
        maxPerHour: config.limits.maxPerHour,
        hourlyCount: collector.hourlyCount(),
        sessionCollected: collector.sessionCollected(),
        sessionSkipped: collector.sessionSkipped(),
      };
    },
    whenIdle(): Promise<void> {
      return collector.whenIdle();
    },
  };
  return {
    service,
    close(): void {
      closed = true;
    },
  };
}
