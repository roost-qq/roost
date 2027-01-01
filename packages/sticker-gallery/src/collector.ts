// SPDX-License-Identifier: MPL-2.0
/**
 * Inbound sticker collector: subscribes to `message.received`, lazily resolves
 * image attachments through `attachments.resolve@1`, validates magic bytes /
 * dimensions / thresholds, then commits deduplicated entries to the local
 * index and `files.store@1` (kind `"sticker"`, refKind `"sticker-gallery"`).
 */
import type { Context } from "@roost/kernel";
import {
  CONTRACTS,
  matchesIdentity,
  type AttachmentContent,
  type AttachmentResolveService,
  type FileRef,
  type FilesStoreService,
  type HostApi,
  type MessageAttachment,
} from "@roost/sdk";
import type { GalleryIndex } from "./db.js";
import {
  base64DecodedLength,
  decodeBase64Strict,
  extractDataUrl,
  normalizeImageMime,
  readImageDimensions,
  sniffStickerFormat,
} from "./image.js";
import {
  STICKER_FORMAT_BY_MIME,
  STICKER_MIME_TYPES,
  type ResolvedStickerGalleryConfig,
  type StickerFormat,
  type StickerSource,
  type StickerSourcePolicy,
} from "./types.js";

const HOUR_MS = 3_600_000;
const MAX_ATTACHMENTS_PER_MESSAGE = 16;
const MAX_SEEN_KEYS = 2048;
const DISPOSE_DRAIN_MS = 1000;
const CONTROL_OR_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
const FORMAT_EXTENSION = new Map<StickerFormat, string>([["png", "png"], ["jpeg", "jpg"], ["gif", "gif"], ["webp", "webp"]]);
const CHANNEL_TYPES = new Set(["group", "private", "channel"]);

interface Candidate { index: number; attachment: MessageAttachment }
interface ParsedMessage {
  id: string; platform: string; botId: string;
  channelType: "group" | "private" | "channel"; channelId: string; senderId: string;
  candidates: Candidate[];
}
type Ok<T> = { ok: true; value: T };
type Fail = { ok: false; reason: string };
type Result<T> = Ok<T> | Fail;
interface DecodedImage { bytes: Uint8Array; format: StickerFormat; mimeType: string; width: number; height: number }
interface PreparedSticker extends DecodedImage { size: number; sha256: string }

export interface StickerCollectorDeps {
  ctx: Context;
  host: HostApi;
  config: ResolvedStickerGalleryConfig;
  index: GalleryIndex;
  runExclusive: <T>(task: () => Promise<T>) => Promise<T>;
}

export interface StickerCollector {
  handleMessage(raw: unknown): void;
  whenIdle(): Promise<void>;
  dispose(): Promise<void>;
  hourlyCount(now?: number): number;
  sessionCollected(): number;
  sessionSkipped(): number;
}

const ok = <T>(value: T): Ok<T> => ({ ok: true, value });
const fail = (reason: string): Fail => ({ ok: false, reason });

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  return true;
}

function sanitizeToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CONTROL_OR_INVISIBLE, "").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.slice(0, 128);
}

function isUnsafeName(name: string): boolean {
  if (name.length === 0) return false;
  if (name === ".") return true;
  return name === "..";
}

function sanitizeFilename(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const parts = raw.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? "";
  const cleaned = base.replace(CONTROL_OR_INVISIBLE, "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  if (isUnsafeName(cleaned)) return undefined;
  const bounded = [...cleaned].slice(0, 64).join("");
  if (isUnsafeName(bounded)) return undefined;
  return bounded;
}

function isImageCandidate(record: Record<string, unknown>): boolean {
  if (record.kind === "image") return true;
  if (record.kind === "other") return true;
  if (typeof record.contentType !== "string") return false;
  return record.contentType.trim().toLowerCase().startsWith("image/");
}

function collectCandidates(raw: unknown): Candidate[] {
  if (!Array.isArray(raw)) return [];
  const out: Candidate[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (out.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    const attachment = raw[index];
    if (!isPlainRecord(attachment)) continue;
    if (!isImageCandidate(attachment)) continue;
    out.push({ index, attachment: attachment as unknown as MessageAttachment });
  }
  return out;
}

function parseChannel(raw: unknown): { id: string; type: "group" | "private" | "channel" } | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const id = sanitizeToken(raw.id);
  if (id === undefined) return undefined;
  if (typeof raw.type !== "string") return undefined;
  if (!CHANNEL_TYPES.has(raw.type)) return undefined;
  return { id, type: raw.type as "group" | "private" | "channel" };
}

function parseSenderId(raw: unknown): string | undefined {
  if (!isPlainRecord(raw)) return undefined;
  return sanitizeToken(raw.id);
}

function parseMessage(raw: unknown): ParsedMessage | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const id = sanitizeToken(raw.id);
  const platform = sanitizeToken(raw.platform);
  const botId = sanitizeToken(raw.botId);
  if (id === undefined) return undefined;
  if (platform === undefined) return undefined;
  if (botId === undefined) return undefined;
  const channel = parseChannel(raw.channel);
  if (channel === undefined) return undefined;
  const senderId = parseSenderId(raw.sender);
  if (senderId === undefined) return undefined;
  const candidates = collectCandidates(raw.attachments);
  return { id, platform, botId, channelType: channel.type, channelId: channel.id, senderId, candidates };
}

function messageKey(message: ParsedMessage, index: number): string {
  return `${message.platform}:${message.botId}:${message.id}:${index}`;
}

function channelAllowed(type: ParsedMessage["channelType"], policy: StickerSourcePolicy): boolean {
  if (type === "group") return policy.groups;
  if (type === "private") return policy.private;
  return false;
}

function ownerAllowed(message: ParsedMessage, policy: StickerSourcePolicy): boolean {
  if (policy.collectWho === "all") return true;
  const target = { platform: message.platform, id: message.senderId };
  return policy.owners.some((entry) => matchesIdentity(entry, target));
}

function sourceAllowed(message: ParsedMessage, policy: StickerSourcePolicy): boolean {
  if (!channelAllowed(message.channelType, policy)) return false;
  return ownerAllowed(message, policy);
}

function buildSource(host: HostApi, message: ParsedMessage, config: ResolvedStickerGalleryConfig): StickerSource {
  const hashInput = `${message.platform}:${message.botId}:${message.senderId}`;
  const senderId = config.privacy.hashSenderId ? `h_${host.sha256(hashInput).slice(0, 16)}` : message.senderId;
  const source: StickerSource = { platform: message.platform, botId: message.botId, scopeId: message.channelId, senderId };
  if (config.privacy.includeMessageId) source.messageId = message.id;
  return source;
}

function buildFilename(raw: unknown, format: StickerFormat, config: ResolvedStickerGalleryConfig): string {
  const fallback = `sticker.${FORMAT_EXTENSION.get(format) ?? "img"}`;
  if (!config.privacy.includeFilename) return fallback;
  return sanitizeFilename(raw) ?? fallback;
}

function waitBounded(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise.then(() => undefined, () => undefined), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function resolveDeclaredMime(content: Extract<AttachmentContent, { status: "ok"; kind: "image" }>, config: ResolvedStickerGalleryConfig): Result<{ declaredMime: string; declaredFormat: StickerFormat; base64: string }> {
  const parsedUrl = extractDataUrl(content.dataUrl);
  if (parsedUrl === undefined) return fail("invalid_data_url");
  const declaredMime = normalizeImageMime(content.mimeType);
  if (declaredMime === undefined) return fail("format_not_allowed");
  const declaredFormat = STICKER_FORMAT_BY_MIME.get(declaredMime);
  if (declaredFormat === undefined) return fail("format_not_allowed");
  if (normalizeImageMime(parsedUrl.mime) !== declaredMime) return fail("mime_mismatch");
  if (!config.thresholds.allowedFormats.includes(declaredFormat)) return fail("format_not_allowed");
  return ok({ declaredMime, declaredFormat, base64: parsedUrl.base64 });
}

function decodeBytes(base64: string, thresholds: ResolvedStickerGalleryConfig["thresholds"]): Result<Uint8Array> {
  const approximate = base64DecodedLength({ base64 });
  if (approximate === undefined) return fail("invalid_base64");
  if (approximate > thresholds.maxBytes) return fail("too_large");
  const bytes = decodeBase64Strict({ base64, maxBytes: thresholds.maxBytes });
  if (bytes === undefined) return fail("invalid_base64");
  if (bytes.byteLength === 0) return fail("empty");
  if (bytes.byteLength < thresholds.minBytes) return fail("too_small");
  if (bytes.byteLength > thresholds.maxBytes) return fail("too_large");
  return ok(bytes);
}

function validateDims(dims: { width: number; height: number } | undefined, thresholds: ResolvedStickerGalleryConfig["thresholds"]): Result<{ width: number; height: number }> {
  if (dims === undefined) return fail("dimensions_unreadable");
  if (Math.max(dims.width, dims.height) > thresholds.maxEdge) return fail("edge_too_large");
  const ratio = dims.width / dims.height;
  if (ratio < thresholds.minRatio) return fail("ratio_out_of_range");
  if (ratio > thresholds.maxRatio) return fail("ratio_out_of_range");
  return ok(dims);
}

function validateImage(bytes: Uint8Array, declaredMime: string, declaredFormat: StickerFormat, thresholds: ResolvedStickerGalleryConfig["thresholds"]): Result<DecodedImage> {
  const format = sniffStickerFormat(bytes);
  if (format === undefined) return fail("format_unsupported");
  if (STICKER_MIME_TYPES[format] !== declaredMime) return fail("mime_mismatch");
  if (!thresholds.allowedFormats.includes(format)) return fail("format_not_allowed");
  const dims = validateDims(readImageDimensions({ format, bytes }), thresholds);
  if (!dims.ok) return dims;
  return ok({ bytes, format, mimeType: STICKER_MIME_TYPES[format], width: dims.value.width, height: dims.value.height });
}

function decodeImageContent(content: Extract<AttachmentContent, { status: "ok"; kind: "image" }>, config: ResolvedStickerGalleryConfig): Result<DecodedImage> {
  const mime = resolveDeclaredMime(content, config);
  if (!mime.ok) return mime;
  const bytes = decodeBytes(mime.value.base64, config.thresholds);
  if (!bytes.ok) return bytes;
  return validateImage(bytes.value, mime.value.declaredMime, mime.value.declaredFormat, config.thresholds);
}

function resolveBounded(input: {
  resolver: AttachmentResolveService; attachment: MessageAttachment; messageId: string;
  timeoutMs: number; signal: AbortSignal;
}): Promise<AttachmentContent | undefined> {
  if (input.signal.aborted) return Promise.resolve(undefined);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => { controller.abort(); reject(new Error("aborted")); };
    input.signal.addEventListener("abort", onAbort, { once: true });
  });
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("resolve timeout")); }, input.timeoutMs);
  });
  abortPromise.catch(() => {});
  timeoutPromise.catch(() => {});
  const call = Promise.resolve().then(() => input.resolver.resolve({ attachment: input.attachment, messageId: input.messageId, signal: controller.signal }));
  const settled = Promise.race([call, timeoutPromise, abortPromise]);
  return settled.catch(() => undefined).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) input.signal.removeEventListener("abort", onAbort);
  });
}

export function createStickerCollector(deps: StickerCollectorDeps): StickerCollector {
  const { ctx, host, config, index, runExclusive } = deps;
  const pending = new Set<Promise<void>>();
  const inFlight = new Set<string>();
  const seen = new Map<string, true>();
  const hourly: number[] = [];
  const abort = new AbortController();
  let disposed = false;
  let sessionCollected = 0;
  let sessionSkipped = 0;
  let idCounter = 0;

  function log(line: string): void {
    try { config.logger(line); } catch { /* logger failures never affect collection */ }
  }
  function skip(reason: string): void {
    sessionSkipped += 1;
    log(`[sticker-gallery] skipped (${reason})`);
  }
  function markSeen(key: string): void {
    if (seen.has(key)) return;
    seen.set(key, true);
    if (seen.size <= MAX_SEEN_KEYS) return;
    const oldest = seen.keys().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  function pruneHourly(now: number): void {
    const cutoff = now - HOUR_MS;
    while (hourly.length > 0 && hourly[0]! <= cutoff) hourly.shift();
  }
  function newEntryId(): string {
    const hex = String(host.uuid()).replace(/-/g, "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(hex)) return `stg_${hex}`;
    idCounter += 1;
    return `stg_${host.sha256(`${host.now()}:${idCounter}:${sessionCollected}`).slice(0, 32)}`;
  }
  async function releaseQuietly(store: FilesStoreService, ref: FileRef, entryId: string): Promise<void> {
    try { await store.release({ ref, refKind: "sticker-gallery", refId: entryId }); } catch { /* best-effort */ }
  }

  async function resolveAndDecode(message: ParsedMessage, candidate: Candidate): Promise<Result<PreparedSticker>> {
    const resolver = ctx.get<AttachmentResolveService>(CONTRACTS.attachmentResolve);
    if (resolver === undefined) return fail("no_resolver");
    const store = ctx.get<FilesStoreService>(CONTRACTS.filesStore);
    if (store === undefined) return fail("no_store");
    const content = await resolveBounded({
      resolver, attachment: candidate.attachment, messageId: message.id,
      timeoutMs: config.resolveTimeoutMs, signal: abort.signal,
    });
    if (content === undefined) return fail("resolve_failed");
    if (content.status !== "ok") return fail("unsupported");
    if (content.kind !== "image") return fail("not_image");
    const decoded = decodeImageContent(content, config);
    if (!decoded.ok) return decoded;
    const sha256 = host.sha256(decoded.value.bytes).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) return fail("hash_failed");
    return ok({ ...decoded.value, size: decoded.value.bytes.byteLength, sha256 });
  }

  function precheckCommit(sticker: PreparedSticker): string | undefined {
    if (index.getBySha(sticker.sha256) !== undefined) return "duplicate";
    const now = host.now();
    pruneHourly(now);
    if (hourly.length >= config.limits.maxPerHour) return "rate_limited";
    const totals = index.totals();
    if (totals.entries >= config.limits.maxEntries) return "entry_quota";
    if (totals.bytes + sticker.size > config.limits.maxTotalBytes) return "byte_quota";
    return undefined;
  }

  async function putSticker(store: FilesStoreService, input: {
    sticker: PreparedSticker; entryId: string; filename: string; source: StickerSource;
  }): Promise<Result<FileRef>> {
    try {
      const put = await store.put({
        kind: "sticker",
        bytes: input.sticker.bytes,
        filename: input.filename,
        contentType: input.sticker.mimeType,
        meta: {
          _v: 1, source: "sticker-gallery", entryId: input.entryId, format: input.sticker.format,
          width: input.sticker.width, height: input.sticker.height,
          platform: input.source.platform, botId: input.source.botId, scopeId: input.source.scopeId,
        },
      });
      return ok(put.ref);
    } catch {
      return fail("store_put_failed");
    }
  }

  async function retainSticker(store: FilesStoreService, ref: FileRef, entryId: string): Promise<boolean> {
    try {
      await store.retain({ ref, refKind: "sticker-gallery", refId: entryId });
      return true;
    } catch {
      return false;
    }
  }

  async function commitSticker(message: ParsedMessage, candidate: Candidate, sticker: PreparedSticker): Promise<string | undefined> {
    if (disposed) return "disposed";
    const reason = precheckCommit(sticker);
    if (reason !== undefined) return reason;
    const store = ctx.get<FilesStoreService>(CONTRACTS.filesStore);
    if (store === undefined) return "no_store";
    const entryId = newEntryId();
    const filename = buildFilename(candidate.attachment.filename, sticker.format, config);
    const source = buildSource(host, message, config);
    const put = await putSticker(store, { sticker, entryId, filename, source });
    if (!put.ok) return put.reason;
    if (disposed) { await releaseQuietly(store, put.value, entryId); return "disposed"; }
    const retained = await retainSticker(store, put.value, entryId);
    if (!retained) { await releaseQuietly(store, put.value, entryId); return "store_retain_failed"; }
    if (disposed) { await releaseQuietly(store, put.value, entryId); return "disposed"; }
    const now = host.now();
    try {
      index.insert({
        id: entryId, ref: put.value, sha256: sticker.sha256, filename, contentType: sticker.mimeType,
        size: sticker.size, width: sticker.width, height: sticker.height, source, collectedAt: now,
      });
    } catch {
      await releaseQuietly(store, put.value, entryId);
      return "index_write_failed";
    }
    hourly.push(now);
    sessionCollected += 1;
    log(`[sticker-gallery] collected ${entryId} (${sticker.size} bytes)`);
    return undefined;
  }

  async function collectOne(message: ParsedMessage, candidate: Candidate): Promise<void> {
    try {
      const prepared = await resolveAndDecode(message, candidate);
      if (!prepared.ok) { skip(prepared.reason); return; }
      const reason = await runExclusive(() => commitSticker(message, candidate, prepared.value));
      if (reason !== undefined) skip(reason);
    } catch {
      skip("internal_error");
    }
  }

  function precheckGate(): string | undefined {
    pruneHourly(host.now());
    if (hourly.length >= config.limits.maxPerHour) return "rate_limited";
    if (index.totals().entries >= config.limits.maxEntries) return "entry_quota";
    return undefined;
  }

  function runCandidateTask(message: ParsedMessage, candidate: Candidate, key: string): Promise<void> {
    let task: Promise<void>;
    task = collectOne(message, candidate).catch(() => { skip("internal_error"); }).finally(() => {
      inFlight.delete(key);
      markSeen(key);
      pending.delete(task);
    });
    return task;
  }

  function scheduleCandidate(message: ParsedMessage, candidate: Candidate, gate: string | undefined): void {
    const key = messageKey(message, candidate.index);
    if (seen.has(key)) return;
    if (inFlight.has(key)) return;
    if (gate !== undefined) { markSeen(key); skip(gate); return; }
    inFlight.add(key);
    pending.add(runCandidateTask(message, candidate, key));
  }

  function dispatchMessage(raw: unknown): void {
    const message = parseMessage(raw);
    if (message === undefined) return;
    if (message.candidates.length === 0) return;
    if (!sourceAllowed(message, config.sources)) return;
    const gate = precheckGate();
    for (const candidate of message.candidates) scheduleCandidate(message, candidate, gate);
  }

  function handleMessage(raw: unknown): void {
    if (disposed) return;
    try { dispatchMessage(raw); } catch { log("[sticker-gallery] message handler failed"); }
  }

  async function whenIdle(): Promise<void> {
    while (pending.size > 0) await Promise.allSettled([...pending]);
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    abort.abort();
    if (pending.size === 0) return;
    await waitBounded(whenIdle(), DISPOSE_DRAIN_MS);
  }

  return {
    handleMessage, whenIdle, dispose,
    hourlyCount(now = host.now()): number {
      pruneHourly(now);
      return hourly.length;
    },
    sessionCollected: () => sessionCollected,
    sessionSkipped: () => sessionSkipped,
  };
}
